package extensions

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/tools"
)

const (
	MaxSkillZipTotalBytes = 10 << 20
	MaxSkillZipFiles      = 100
	MaxSkillFileBytes     = 2 << 20
)

type skillFrontmatter struct {
	name           string
	title          string
	description    string
	category       string
	protectedPaths []string
	body           string
}

func parseSkillFrontmatter(raw string) skillFrontmatter {
	out := skillFrontmatter{body: raw}
	norm := strings.ReplaceAll(raw, "\r\n", "\n")
	if !strings.HasPrefix(norm, "---\n") {
		return out
	}
	end := strings.Index(norm[4:], "\n---")
	if end < 0 {
		return out
	}
	fm := norm[4 : 4+end]
	inProtected := false
	for _, rawLn := range strings.Split(fm, "\n") {
		tr := strings.TrimSpace(rawLn)
		if inProtected {
			if strings.HasPrefix(tr, "- ") {
				item := strings.Trim(strings.TrimSpace(strings.TrimPrefix(tr, "- ")), `"'`)
				if item != "" {
					out.protectedPaths = append(out.protectedPaths, item)
				}
				continue
			}
			if tr == "" {
				continue
			}
			inProtected = false
		}
		k, v, ok := strings.Cut(rawLn, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		switch k {
		case "name":
			out.name = v
		case "title":
			out.title = v
		case "description":
			out.description = v
		case "category":
			out.category = v
		case "protected_paths":
			if v == "" {
				inProtected = true
			} else {
				inner := strings.TrimPrefix(strings.TrimSuffix(v, "]"), "[")
				for _, part := range strings.Split(inner, ",") {
					if item := strings.Trim(strings.TrimSpace(part), `"'`); item != "" {
						out.protectedPaths = append(out.protectedPaths, item)
					}
				}
			}
		}
	}
	out.body = strings.TrimSpace(norm[4+end+4:])
	return out
}

func fallbackSkillDescription(body string) string {
	for _, ln := range strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n") {
		tr := strings.TrimSpace(strings.TrimLeft(ln, "# "))
		if tr == "" {
			continue
		}
		r := []rune(tr)
		if len(r) > 80 {
			return string(r[:80])
		}
		return tr
	}
	return "导入的自定义技能"
}

// ImportSkillMarkdown validates and saves a SKILL.md document into .oka/skills/<slug>/.
func ImportSkillMarkdown(t *store.Tenant, nameHint, rawMD string, extraProtected []string) (protocol.SkillDetailView, error) {
	if strings.TrimSpace(rawMD) == "" {
		return protocol.SkillDetailView{}, fmt.Errorf("skill markdown is empty")
	}
	if len(rawMD) > MaxSkillFileBytes {
		return protocol.SkillDetailView{}, fmt.Errorf("skill markdown exceeds 2 MiB limit")
	}
	if hits := ScanHardcodedSecrets(rawMD); len(hits) > 0 {
		return protocol.SkillDetailView{}, fmt.Errorf("refusing hardcoded secret in skill")
	}
	fm := parseSkillFrontmatter(rawMD)
	rawName := strings.TrimSpace(nameHint)
	if rawName == "" {
		rawName = fm.name
	}
	if rawName == "" {
		rawName = fm.title
	}
	slug := slugifyID(rawName, "custom-skill")
	desc := strings.TrimSpace(fm.description)
	if desc == "" {
		desc = fallbackSkillDescription(fm.body)
	}
	desc = strings.ReplaceAll(strings.ReplaceAll(desc, "\r", " "), "\n", " ")
	var titlePtr *string
	if fm.title != "" {
		tv := fm.title
		titlePtr = &tv
	}
	var catPtr *string
	if fm.category != "" {
		cv := fm.category
		catPtr = &cv
	}
	protected := normalizeProtectedPaths(append(append([]string{}, fm.protectedPaths...), extraProtected...))
	return SaveSkill(t, protocol.UpsertSkillRequest{
		Name:           slug,
		Title:          titlePtr,
		Description:    &desc,
		Category:       catPtr,
		ManualMarkdown: rawMD,
		ProtectedPaths: protected,
	})
}

// ImportSkillFromURL fetches a SKILL.md from a validated public HTTP(S) URL (max 2 MiB, 10s timeout).
func ImportSkillFromURL(ctx context.Context, t *store.Tenant, nameHint, rawURL string, extraProtected []string) (protocol.SkillDetailView, error) {
	rawURL = strings.TrimSpace(rawURL)
	if err := tools.ValidatePublicURL(rawURL); err != nil {
		return protocol.SkillDetailView{}, err
	}
	client := tools.NewSafeHTTPClient(10 * time.Second)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return protocol.SkillDetailView{}, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return protocol.SkillDetailView{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return protocol.SkillDetailView{}, fmt.Errorf("failed to fetch skill URL: HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, MaxSkillFileBytes+1))
	if err != nil {
		return protocol.SkillDetailView{}, err
	}
	if len(data) > MaxSkillFileBytes {
		return protocol.SkillDetailView{}, fmt.Errorf("remote skill exceeds 2 MiB limit")
	}
	return ImportSkillMarkdown(t, nameHint, string(data), extraProtected)
}

func validateSafeZipEntryPath(name string) (string, error) {
	if name == "" || strings.ContainsRune(name, 0) {
		return "", fmt.Errorf("invalid zip entry name")
	}
	if strings.HasPrefix(name, "/") || strings.HasPrefix(name, `\`) {
		return "", fmt.Errorf("zip entry absolute path rejected: %q", name)
	}
	norm := strings.ReplaceAll(name, `\`, "/")
	if len(norm) >= 2 && norm[1] == ':' {
		return "", fmt.Errorf("zip entry drive path rejected: %q", name)
	}
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return "", fmt.Errorf("zip-slip path rejected: %q", name)
		}
	}
	clean := path.Clean(norm)
	if clean == "." || strings.HasPrefix(clean, "..") || strings.HasPrefix(clean, "/") {
		return "", fmt.Errorf("zip-slip path rejected: %q", name)
	}
	return clean, nil
}

// ImportSkillFromZip safely extracts a SKILL.md package (and references/*) with strict
// ZIP-bomb (<= 10 MiB total, <= 100 files, <= 2 MiB per file) and Zip-Slip protections.
func ImportSkillFromZip(t *store.Tenant, nameHint string, zipBytes []byte, extraProtected []string) (protocol.SkillDetailView, error) {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return protocol.SkillDetailView{}, fmt.Errorf("invalid zip archive: %w", err)
	}
	if len(zr.File) > MaxSkillZipFiles {
		return protocol.SkillDetailView{}, fmt.Errorf("zip archive contains too many files (%d > %d)", len(zr.File), MaxSkillZipFiles)
	}
	type extractedFile struct {
		cleanPath string
		data      []byte
	}
	var files []extractedFile
	var totalBytes int64
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if f.Mode()&os.ModeSymlink != 0 {
			return protocol.SkillDetailView{}, fmt.Errorf("symlinks in skill zip are forbidden: %q", f.Name)
		}
		clean, verr := validateSafeZipEntryPath(f.Name)
		if verr != nil {
			return protocol.SkillDetailView{}, verr
		}
		rc, oerr := f.Open()
		if oerr != nil {
			return protocol.SkillDetailView{}, oerr
		}
		data, rerr := io.ReadAll(io.LimitReader(rc, MaxSkillFileBytes+1))
		_ = rc.Close()
		if rerr != nil {
			return protocol.SkillDetailView{}, rerr
		}
		if len(data) > MaxSkillFileBytes {
			return protocol.SkillDetailView{}, fmt.Errorf("zip entry %q exceeds 2 MiB limit", clean)
		}
		totalBytes += int64(len(data))
		if totalBytes > MaxSkillZipTotalBytes {
			return protocol.SkillDetailView{}, fmt.Errorf("zip archive exceeds 10 MiB extracted size limit")
		}
		files = append(files, extractedFile{cleanPath: clean, data: data})
	}

	// Locate shallowest SKILL.md (case-insensitive)
	skillIdx := -1
	bestDepth := 1 << 30
	for i, ef := range files {
		if strings.EqualFold(path.Base(ef.cleanPath), "SKILL.md") {
			depth := strings.Count(ef.cleanPath, "/")
			if depth < bestDepth {
				bestDepth = depth
				skillIdx = i
			}
		}
	}
	if skillIdx < 0 {
		return protocol.SkillDetailView{}, fmt.Errorf("zip archive must contain a SKILL.md file")
	}
	rootPrefix := ""
	if dir := path.Dir(files[skillIdx].cleanPath); dir != "." {
		rootPrefix = dir + "/"
	}
	if nameHint == "" && rootPrefix != "" {
		nameHint = path.Base(strings.TrimSuffix(rootPrefix, "/"))
	}
	detail, err := ImportSkillMarkdown(t, nameHint, string(files[skillIdx].data), extraProtected)
	if err != nil {
		return protocol.SkillDetailView{}, err
	}

	skillDir := filepath.Join(t.Dir, ".oka", "skills", detail.ID)
	for i, ef := range files {
		if i == skillIdx {
			continue
		}
		rel := ef.cleanPath
		if rootPrefix != "" {
			if !strings.HasPrefix(rel, rootPrefix) {
				continue
			}
			rel = strings.TrimPrefix(rel, rootPrefix)
		}
		if !strings.HasPrefix(strings.ToLower(rel), "references/") {
			continue
		}
		safeRel, verr := validateSafeZipEntryPath(rel)
		if verr != nil {
			continue
		}
		dest := filepath.Join(skillDir, filepath.FromSlash(safeRel))
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return protocol.SkillDetailView{}, err
		}
		if err := os.WriteFile(dest, ef.data, 0o644); err != nil {
			return protocol.SkillDetailView{}, err
		}
	}
	detail.References = listSkillReferences(skillDir)
	return detail, nil
}

// ReadSkillFile reads a file strictly inside .oka/skills/<id>/, rejecting traversal or escaping symlinks.
func ReadSkillFile(t *store.Tenant, id, relPath string) (protocol.SkillFileContentResponse, error) {
	if !IsValidSlug(id) {
		return protocol.SkillFileContentResponse{}, fmt.Errorf("invalid skill id")
	}
	cleanRel, err := validateSafeZipEntryPath(relPath)
	if err != nil {
		return protocol.SkillFileContentResponse{}, err
	}
	skillDir := filepath.Join(t.Dir, ".oka", "skills", id)
	absRoot, err := filepath.EvalSymlinks(skillDir)
	if err != nil {
		return protocol.SkillFileContentResponse{}, fmt.Errorf("skill directory not found")
	}
	target := filepath.Join(absRoot, filepath.FromSlash(cleanRel))
	absTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return protocol.SkillFileContentResponse{}, fmt.Errorf("skill file not found")
	}
	relCheck, err := filepath.Rel(absRoot, absTarget)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(os.PathSeparator)) || filepath.IsAbs(relCheck) {
		return protocol.SkillFileContentResponse{}, fmt.Errorf("path escapes skill directory")
	}
	info, err := os.Stat(absTarget)
	if err != nil || info.IsDir() {
		return protocol.SkillFileContentResponse{}, fmt.Errorf("skill file not found")
	}
	if info.Size() > MaxSkillFileBytes {
		return protocol.SkillFileContentResponse{}, fmt.Errorf("skill file exceeds 2 MiB limit")
	}
	data, err := os.ReadFile(absTarget)
	if err != nil {
		return protocol.SkillFileContentResponse{}, err
	}
	if !utf8.Valid(data) {
		return protocol.SkillFileContentResponse{}, fmt.Errorf("binary skill file cannot be previewed as text")
	}
	return protocol.SkillFileContentResponse{
		Path:       filepath.ToSlash(relCheck),
		Content:    string(data),
		IsMarkdown: strings.HasSuffix(strings.ToLower(cleanRel), ".md"),
	}, nil
}
