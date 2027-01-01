package httpapi

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/wuonhai/oka/internal/docs"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

var (
	uploadIDRe    = regexp.MustCompile(`^[a-zA-Z0-9._-]{4,64}$`)
	uploadBufPool = sync.Pool{
		New: func() any {
			b := make([]byte, 32*1024)
			return &b
		},
	}
)

func isValidUploadID(id string) bool {
	if !uploadIDRe.MatchString(id) {
		return false
	}
	return !strings.Contains(id, "..") && !strings.ContainsAny(id, `/\`)
}

func isWithinDir(base, candidate string) bool {
	absBase, errB := filepath.Abs(base)
	absCand, errC := filepath.Abs(candidate)
	if errB != nil || errC != nil {
		return false
	}
	rel, err := filepath.Rel(absBase, absCand)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, docs.MaxUploadBytes+1024*1024)
	mr, err := r.MultipartReader()
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "expected multipart/form-data upload"})
		return
	}

	id := shortID("up")
	dstPath := filepath.Join(tn.UploadsDir, id)
	var (
		safeName string
		mime     string
		n        int64
		gotFile  bool
	)
	for {
		part, perr := mr.NextPart()
		if perr == io.EOF {
			break
		}
		if perr != nil {
			if gotFile {
				_ = os.Remove(dstPath)
			}
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "upload exceeds 64 MiB limit or malformed stream", "code": "PAYLOAD_TOO_LARGE"})
			return
		}
		if part.FormName() != "file" {
			_ = part.Close()
			continue
		}
		gotFile = true
		safeName = filepath.Base(strings.ReplaceAll(part.FileName(), "\\", "/"))
		if safeName == "" || safeName == "." || safeName == "/" {
			safeName = id
		}
		mime = part.Header.Get("Content-Type")
		if mime == "" {
			mime = "application/octet-stream"
		}
		if err := os.MkdirAll(tn.UploadsDir, 0o755); err != nil {
			_ = part.Close()
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		dst, cerr := os.Create(dstPath)
		if cerr != nil {
			_ = part.Close()
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": cerr.Error()})
			return
		}
		bufPtr := uploadBufPool.Get().(*[]byte)
		written, copyErr := io.CopyBuffer(dst, io.LimitReader(part, docs.MaxUploadBytes+1), *bufPtr)
		uploadBufPool.Put(bufPtr)
		closeErr := dst.Close()
		_ = part.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(dstPath)
			if copyErr != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"error": copyErr.Error()})
			} else {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"error": closeErr.Error()})
			}
			return
		}
		if written > docs.MaxUploadBytes {
			_ = os.Remove(dstPath)
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "file exceeds 64 MiB limit", "code": "PAYLOAD_TOO_LARGE"})
			return
		}
		n = written
		break
	}
	if !gotFile {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing multipart file field"})
		return
	}

	now := store.NowMs()
	if _, err := tn.DB.Exec(`INSERT INTO uploads (id, name, mime, size, rel_path, created_at) VALUES (?, ?, ?, ?, ?, ?)`, id, safeName, mime, n, id, now); err != nil {
		_ = os.Remove(dstPath)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	kind, pmode := docs.ClassifyPreviewMode(safeName, mime)
	artID := shortID("art")
	relPath := filepath.Join("..", "uploads_"+tn.WorkspaceID, id)
	dlURL := fmt.Sprintf("/v1/artifacts/%s/download", artID)
	if _, err := tn.DB.Exec(
		`INSERT INTO artifacts (id, task_id, task_title, kind, title, rel_path, mime, size, preview_mode, created_at)
		 VALUES (?, 'upload', '上传文件', ?, ?, ?, ?, ?, ?, ?)`,
		artID, string(kind), safeName, relPath, mime, n, string(pmode), now,
	); err != nil {
		_, _ = tn.DB.Exec(`DELETE FROM uploads WHERE id = ?`, id)
		_ = os.Remove(dstPath)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	art := protocol.Artifact{
		ID:          artID,
		TaskID:      "upload",
		TaskTitle:   "上传文件",
		Kind:        kind,
		Title:       safeName,
		RelPath:     relPath,
		Mime:        mime,
		Size:        uint64(n),
		Source:      "user",
		PreviewMode: pmode,
		DownloadURL: dlURL,
		CreatedAt:   now,
	}
	_, _ = tn.Ring.PublishDurable(tn.DB, "artifact.published", map[string]any{"artifact": art})
	upURL := fmt.Sprintf("/v1/uploads/%s", id)
	writeJSON(w, http.StatusOK, protocol.UploadReceipt{ID: id, Name: safeName, Mime: mime, Size: uint64(n), Status: "stored", URL: &upURL})
}

func (s *Server) handleGetUpload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !isValidUploadID(id) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid upload id", "code": "INVALID_ID"})
		return
	}
	tn, ok := s.resolveFileTenant(w, r, "upload", id)
	if !ok {
		return
	}
	var name, mime, rel string
	if err := tn.DB.QueryRow(`SELECT name, mime, rel_path FROM uploads WHERE id = ?`, id).Scan(&name, &mime, &rel); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "upload not found"})
		return
	}
	if rel == "" {
		rel = id
	}
	full := filepath.Join(tn.UploadsDir, filepath.Base(rel))
	if !isWithinDir(tn.UploadsDir, full) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid upload path"})
		return
	}
	s.streamFile(w, r, full, name, mime, r.URL.Query().Get("inline") == "1")
}

func (s *Server) handleDeleteUpload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !isValidUploadID(id) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid upload id", "code": "INVALID_ID"})
		return
	}
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var rel string
	_ = tn.DB.QueryRow(`SELECT rel_path FROM uploads WHERE id = ?`, id).Scan(&rel)
	res, err := tn.DB.Exec(`DELETE FROM uploads WHERE id = ?`, id)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "upload not found"})
		return
	}
	// Remove associated upload artifact rows so no dangling orphans remain
	upRel := filepath.Join("..", "uploads_"+tn.WorkspaceID, id)
	_, _ = tn.DB.Exec(`DELETE FROM artifacts WHERE task_id = 'upload' AND (rel_path = ? OR rel_path = ? OR rel_path LIKE ?)`, upRel, id, "%/"+id)
	targetName := id
	if rel != "" && isValidUploadID(filepath.Base(rel)) {
		targetName = filepath.Base(rel)
	}
	full := filepath.Join(tn.UploadsDir, targetName)
	if isWithinDir(tn.UploadsDir, full) {
		_ = os.Remove(full)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListArtifacts(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, task_id, task_title, kind, title, rel_path, mime, size, preview_mode, thumbnail_url, page_count, snapshot_id, thread_id, message_id, created_at FROM artifacts ORDER BY created_at DESC LIMIT 200`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.Artifact{}
	for rows.Next() {
		var a protocol.Artifact
		var k, pm string
		if rows.Scan(&a.ID, &a.TaskID, &a.TaskTitle, &k, &a.Title, &a.RelPath, &a.Mime, &a.Size, &pm, &a.ThumbnailURL, &a.PageCount, &a.SnapshotID, &a.ThreadID, &a.MessageID, &a.CreatedAt) == nil {
			a.Kind = protocol.ArtifactKind(k)
			a.PreviewMode = protocol.ArtifactPreviewMode(pm)
			if a.TaskID == "upload" {
				a.Source = "user"
			} else {
				a.Source = "assistant"
			}
			a.DownloadURL = fmt.Sprintf("/v1/artifacts/%s/download", a.ID)
			out = append(out, a)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleBatchDeleteArtifacts(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.BatchDeleteArtifactsRequest
	_ = decodeJSON(r, &req)
	deleted := 0
	for _, id := range req.IDs {
		if s.deleteOneArtifact(tn, id) {
			deleted++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": deleted})
}

func (s *Server) handleDeleteArtifact(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	if !s.deleteOneArtifact(tn, r.PathValue("id")) {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "artifact not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) deleteOneArtifact(tn *store.Tenant, id string) bool {
	var rel string
	if err := tn.DB.QueryRow(`SELECT rel_path FROM artifacts WHERE id = ?`, id).Scan(&rel); err != nil {
		return false
	}
	_, _ = tn.DB.Exec(`DELETE FROM artifacts WHERE id = ?`, id)
	if full, err := s.artifactFullPath(tn, rel); err == nil {
		_ = os.Remove(full)
	}
	_, _ = tn.Ring.PublishDurable(tn.DB, "artifact.removed", map[string]any{"artifact_id": id})
	return true
}

func (s *Server) handlePreviewArtifact(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var title, rel, mime, pm string
	if err := tn.DB.QueryRow(`SELECT title, rel_path, mime, preview_mode FROM artifacts WHERE id = ?`, id).Scan(&title, &rel, &mime, &pm); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "artifact not found"})
		return
	}
	full, err := s.artifactFullPath(tn, rel)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "file unavailable"})
		return
	}
	sheetIdx, _ := strconv.Atoi(r.URL.Query().Get("sheetIndex"))
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit == 0 && protocol.ArtifactPreviewMode(pm) == protocol.PreviewSheetTable {
		limit = 200
	}
	pv := docs.PreviewFile(id, full, title, protocol.ArtifactPreviewMode(pm), sheetIdx, offset, limit)
	if pv.Mime == "" {
		pv.Mime = mime
	}
	if pv.Mode == protocol.PreviewPdfPages {
		u := fmt.Sprintf("/v1/artifacts/%s/download?inline=1", id)
		pv.PdfURL = &u
	}
	writeJSON(w, http.StatusOK, pv)
}

func (s *Server) handleDownloadArtifact(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	tn, ok := s.resolveFileTenant(w, r, "artifact", id)
	if !ok {
		return
	}
	var title, rel, mime string
	if err := tn.DB.QueryRow(`SELECT title, rel_path, mime FROM artifacts WHERE id = ?`, id).Scan(&title, &rel, &mime); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "artifact not found"})
		return
	}
	full, err := s.artifactFullPath(tn, rel)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "file not found"})
		return
	}
	s.streamFile(w, r, full, title, mime, r.URL.Query().Get("inline") == "1")
}

func (s *Server) resolveFileTenant(w http.ResponseWriter, r *http.Request, kind, resID string) (*store.Tenant, bool) {
	if ticket := strings.TrimSpace(r.URL.Query().Get("ticket")); ticket != "" {
		claims, ok := s.Signer.VerifyDownloadTicket(ticket, store.NowMs())
		if !ok || claims.ResourceID != resID || (claims.Kind != "" && claims.Kind != kind) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid or expired download ticket", "code": "UNAUTHORIZED"})
			return nil, false
		}
		tn, err := s.Pool.Open(claims.WorkspaceID)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return nil, false
		}
		return tn, true
	}
	tn, _, ok := s.requireTenant(w, r)
	return tn, ok
}

func (s *Server) artifactFullPath(tn *store.Tenant, rel string) (string, error) {
	cand := filepath.Clean(filepath.Join(tn.ArtDir, rel))
	if isWithinDir(tn.ArtDir, cand) || isWithinDir(tn.UploadsDir, cand) || isWithinDir(tn.Dir, cand) {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand, nil
		}
	}
	cand2 := filepath.Clean(filepath.Join(tn.Dir, rel))
	if isWithinDir(tn.Dir, cand2) || isWithinDir(tn.UploadsDir, cand2) || isWithinDir(tn.ArtDir, cand2) {
		if st, err := os.Stat(cand2); err == nil && !st.IsDir() {
			return cand2, nil
		}
	}
	return "", os.ErrNotExist
}

func isSafeInlineMIME(raw string) bool {
	base := strings.ToLower(strings.TrimSpace(raw))
	if semi := strings.IndexByte(base, ';'); semi >= 0 {
		base = strings.TrimSpace(base[:semi])
	}
	switch base {
	case "application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif", "text/plain":
		return true
	}
	return strings.HasPrefix(base, "video/") || strings.HasPrefix(base, "audio/")
}

func (s *Server) streamFile(w http.ResponseWriter, r *http.Request, fullPath, filename, mime string, inline bool) {
	f, err := os.Open(fullPath)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "file missing"})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if mime == "" {
		mime = "application/octet-stream"
	}
	h := w.Header()
	h.Set("Content-Type", mime)
	if inline && isSafeInlineMIME(mime) {
		h.Set("Content-Disposition", docs.ContentDispositionInline(filename))
	} else {
		h.Set("Content-Disposition", docs.ContentDispositionAttachment(filename))
	}
	h.Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, filename, st.ModTime(), f)
}
