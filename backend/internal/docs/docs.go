// Package docs implements pure-Go stdlib document parsing, generation, and
// previewing for .xlsx, .csv, .docx, .pdf, markdown, and text without external
// heavy office libraries (keeping the compiled Go binary lean and CGO-free).
package docs

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/csv"
	"encoding/xml"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/wuonhai/oka/internal/protocol"
)

const (
	MaxUploadBytes        int64 = 64 * 1024 * 1024 // 64 MiB
	maxZipEntryBytes      int64 = 16 * 1024 * 1024 // 16 MiB decompressed cap per ZIP member
	maxDocOutputBytes           = 2 * 1024 * 1024  // 2 MiB extracted text cap
	maxPDFReadBytes             = 16 * 1024 * 1024 // 16 MiB PDF read cap
	maxPDFOutputBytes           = 512 * 1024       // 512 KiB extracted PDF text cap
	maxXLSXSharedStrings        = 200_000
	maxXLSXRows                 = 100_000
)

func ClassifyPreviewMode(name, mime string) (protocol.ArtifactKind, protocol.ArtifactPreviewMode) {
	ext := strings.ToLower(filepath.Ext(name))
	ml := strings.ToLower(mime)
	switch ext {
	case ".xlsx", ".csv", ".tsv":
		return protocol.ArtifactSheet, protocol.PreviewSheetTable
	case ".pdf":
		return protocol.ArtifactFile, protocol.PreviewPdfPages
	case ".md", ".markdown":
		return protocol.ArtifactFile, protocol.PreviewMarkdown
	case ".html", ".htm":
		return protocol.ArtifactFile, protocol.PreviewHtml
	case ".txt", ".json", ".yaml", ".yml", ".log", ".docx", ".xml":
		return protocol.ArtifactFile, protocol.PreviewText
	case ".png", ".jpg", ".jpeg", ".webp", ".gif":
		return protocol.ArtifactImage, protocol.PreviewImage
	case ".mp4", ".webm", ".mov":
		return protocol.ArtifactVideo, protocol.PreviewVideo
	}
	switch {
	case strings.HasPrefix(ml, "image/"):
		return protocol.ArtifactImage, protocol.PreviewImage
	case strings.HasPrefix(ml, "video/"):
		return protocol.ArtifactVideo, protocol.PreviewVideo
	case strings.HasPrefix(ml, "text/"):
		return protocol.ArtifactFile, protocol.PreviewText
	default:
		return protocol.ArtifactFile, protocol.PreviewDownloadOnly
	}
}

func ContentDispositionAttachment(filename string) string {
	clean := strings.Map(func(r rune) rune {
		if r == '"' || r == '\r' || r == '\n' || r == '\\' {
			return '_'
		}
		return r
	}, filename)
	if clean == "" {
		clean = "download"
	}
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, clean, url.PathEscape(clean))
}

func PreviewFile(artifactID, path, origFilename string, mode protocol.ArtifactPreviewMode, sheetIdx, offset, limit int) protocol.DocumentPreviewPayload {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	if offset < 0 {
		offset = 0
	}
	title := strings.TrimSpace(origFilename)
	if title == "" {
		title = filepath.Base(path)
	}
	ext := strings.ToLower(filepath.Ext(origFilename))
	if ext == "" {
		ext = strings.ToLower(filepath.Ext(path))
	}
	switch mode {
	case protocol.PreviewSheetTable:
		var (
			page protocol.SheetPreviewPage
			err  error
		)
		if ext == ".xlsx" {
			page, err = ReadXLSXPage(artifactID, path, sheetIdx, offset, limit)
		} else {
			page, err = readDelimitedPage(artifactID, path, ext, offset, limit)
		}
		if err != nil {
			msg := err.Error()
			return protocol.DocumentPreviewPayload{ArtifactID: artifactID, Title: title, Mode: protocol.PreviewDownloadOnly, Reason: &msg}
		}
		sheetName := "Sheet1"
		if page.SheetIndex >= 0 && page.SheetIndex < len(page.SheetNames) {
			sheetName = page.SheetNames[page.SheetIndex]
		}
		headers := page.Headers
		if headers == nil {
			headers = []string{}
		}
		rows := page.Rows
		if rows == nil {
			rows = [][]string{}
		}
		return protocol.DocumentPreviewPayload{
			ArtifactID: artifactID,
			Title:      title,
			Mode:       protocol.PreviewSheetTable,
			Sheet:      &page,
			Sheets:     []protocol.PreviewSheet{{Name: sheetName, Headers: headers, Rows: rows}},
		}
	case protocol.PreviewPdfPages:
		text, pages, err := ExtractPDFText(path)
		if err != nil {
			msg := err.Error()
			return protocol.DocumentPreviewPayload{ArtifactID: artifactID, Title: title, Mode: protocol.PreviewDownloadOnly, Reason: &msg}
		}
		return protocol.DocumentPreviewPayload{
			ArtifactID: artifactID,
			Title:      title,
			Mode:       protocol.PreviewPdfPages,
			Text:       &text,
			PageCount:  &pages,
			Pages:      splitPDFPreviewPages(text),
		}
	case protocol.PreviewMarkdown, protocol.PreviewText, protocol.PreviewHtml:
		if ext == ".docx" {
			txt, err := ExtractDOCXText(path)
			if err != nil {
				msg := err.Error()
				return protocol.DocumentPreviewPayload{ArtifactID: artifactID, Title: title, Mode: protocol.PreviewDownloadOnly, Reason: &msg}
			}
			return protocol.DocumentPreviewPayload{ArtifactID: artifactID, Title: title, Mode: protocol.PreviewText, Text: &txt}
		}
		b, err := readPrefixBytes(path, 512*1024)
		if err != nil {
			msg := err.Error()
			return protocol.DocumentPreviewPayload{ArtifactID: artifactID, Title: title, Mode: protocol.PreviewDownloadOnly, Reason: &msg}
		}
		s := string(bytes.TrimPrefix(b, []byte{0xEF, 0xBB, 0xBF}))
		out := protocol.DocumentPreviewPayload{ArtifactID: artifactID, Title: title, Mode: mode, Text: &s}
		if mode == protocol.PreviewMarkdown {
			out.Markdown = &s
		} else if mode == protocol.PreviewHtml {
			out.Html = &s
		}
		return out
	default:
		return protocol.DocumentPreviewPayload{ArtifactID: artifactID, Title: title, Mode: mode}
	}
}

func splitPDFPreviewPages(text string) []protocol.PreviewPage {
	parts := strings.Split(text, "\f")
	out := make([]protocol.PreviewPage, 0, len(parts))
	for i, pt := range parts {
		out = append(out, protocol.PreviewPage{Page: uint32(i + 1), Text: strings.TrimSpace(pt)})
	}
	return out
}

// ExtractFileForLLM parses uploaded/workspace documents into clean UTF-8 text
// or Markdown tables keyed strictly on origFilename's extension (falling back
// to fullPath's extension or mime).
func ExtractFileForLLM(fullPath, origFilename, mime string, maxChars int) (string, error) {
	if maxChars <= 0 {
		maxChars = 24000
	}
	ext := strings.ToLower(filepath.Ext(origFilename))
	if ext == "" {
		ext = strings.ToLower(filepath.Ext(fullPath))
	}
	var text string
	switch ext {
	case ".csv", ".tsv":
		page, err := readDelimitedPage("", fullPath, ext, 0, 200)
		if err != nil {
			return "", err
		}
		text = formatSheetAsMarkdown("Sheet1", page.Headers, page.Rows, page.TotalRows)
	case ".xlsx":
		first, err := ReadXLSXPage("", fullPath, 0, 0, 200)
		if err != nil {
			return "", err
		}
		var sb strings.Builder
		sheetCount := min(len(first.SheetNames), 5)
		if sheetCount == 0 {
			sheetCount = 1
		}
		for i := 0; i < sheetCount; i++ {
			pg := first
			if i > 0 {
				var err2 error
				pg, err2 = ReadXLSXPage("", fullPath, i, 0, 200)
				if err2 != nil {
					continue
				}
			}
			name := fmt.Sprintf("Sheet%d", i+1)
			if i < len(pg.SheetNames) && pg.SheetNames[i] != "" {
				name = pg.SheetNames[i]
			}
			sb.WriteString(formatSheetAsMarkdown(name, pg.Headers, pg.Rows, pg.TotalRows))
			if i+1 < sheetCount {
				sb.WriteByte('\n')
			}
		}
		text = strings.TrimSpace(sb.String())
	case ".docx":
		var err error
		text, err = ExtractDOCXText(fullPath)
		if err != nil {
			return "", err
		}
	case ".pdf":
		var err error
		text, _, err = ExtractPDFText(fullPath)
		if err != nil {
			return "", err
		}
	case ".md", ".markdown", ".txt", ".json", ".xml", ".html", ".htm", ".yaml", ".yml", ".log":
		b, err := readPrefixBytes(fullPath, maxChars*4+1024)
		if err != nil {
			return "", err
		}
		text = string(bytes.TrimPrefix(b, []byte{0xEF, 0xBB, 0xBF}))
	default:
		if strings.HasPrefix(strings.ToLower(mime), "text/") || strings.Contains(strings.ToLower(mime), "json") || strings.Contains(strings.ToLower(mime), "xml") {
			b, err := readPrefixBytes(fullPath, maxChars*4+1024)
			if err != nil {
				return "", err
			}
			text = string(bytes.TrimPrefix(b, []byte{0xEF, 0xBB, 0xBF}))
		} else {
			return "", fmt.Errorf("unsupported document type %q (%s)", ext, mime)
		}
	}
	return truncateDocRunes(text, maxChars), nil
}

func readPrefixBytes(path string, maxBytes int) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, int64(maxBytes)))
}

func formatSheetAsMarkdown(name string, headers []string, rows [][]string, totalRows int) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "### Sheet: %s (rows=%d)\n", name, totalRows)
	if len(headers) > 0 {
		sb.WriteString("| ")
		sb.WriteString(strings.Join(headers, " | "))
		sb.WriteString(" |\n| ")
		seps := make([]string, len(headers))
		for i := range seps {
			seps[i] = "---"
		}
		sb.WriteString(strings.Join(seps, " | "))
		sb.WriteString(" |\n")
	}
	for _, r := range rows {
		sb.WriteString("| ")
		sb.WriteString(strings.Join(r, " | "))
		sb.WriteString(" |\n")
	}
	return strings.TrimSpace(sb.String())
}

func truncateDocRunes(s string, maxChars int) string {
	r := []rune(s)
	if len(r) <= maxChars {
		return s
	}
	return string(r[:maxChars]) + "\n... [内容已截断]"
}

func WriteCSV(path string, headers []string, rows [][]string) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	// Write UTF-8 BOM so Excel opens CJK CSV cleanly
	_, _ = f.Write([]byte{0xEF, 0xBB, 0xBF})
	w := csv.NewWriter(f)
	if len(headers) > 0 {
		if err := w.Write(headers); err != nil {
			return err
		}
	}
	for _, r := range rows {
		if err := w.Write(r); err != nil {
			return err
		}
	}
	w.Flush()
	return w.Error()
}

func ReadCSVPage(artifactID, path string, offset, limit int) (protocol.SheetPreviewPage, error) {
	return readDelimitedPage(artifactID, path, strings.ToLower(filepath.Ext(path)), offset, limit)
}

func readDelimitedPage(artifactID, path, ext string, offset, limit int) (protocol.SheetPreviewPage, error) {
	f, err := os.Open(path)
	if err != nil {
		return protocol.SheetPreviewPage{}, err
	}
	defer f.Close()
	br := bufio.NewReaderSize(f, 64*1024)
	if bom, _ := br.Peek(3); bytes.Equal(bom, []byte{0xEF, 0xBB, 0xBF}) {
		_, _ = br.Discard(3)
	}
	r := csv.NewReader(br)
	if ext == ".tsv" {
		r.Comma = '\t'
	}
	r.FieldsPerRecord = -1
	r.ReuseRecord = false

	page := protocol.SheetPreviewPage{ArtifactID: artifactID, SheetNames: []string{"Sheet1"}, SheetIndex: 0, Offset: offset}
	rowIdx := 0
	for {
		rec, rerr := r.Read()
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			if rowIdx == 0 {
				return protocol.SheetPreviewPage{}, rerr
			}
			break
		}
		if rowIdx == 0 {
			page.Headers = rec
			rowIdx++
			continue
		}
		dataIdx := rowIdx - 1
		rowIdx++
		if dataIdx < offset {
			continue
		}
		if len(page.Rows) < limit {
			page.Rows = append(page.Rows, rec)
		} else {
			// Stop reading once page window is satisfied (bounded memory & latency on 64 MiB CSV!)
			page.TotalRows = dataIdx + 1
			break
		}
		page.TotalRows = dataIdx + 1
	}
	return page, nil
}

// WriteSimpleXLSX writes a minimal valid multi-row OOXML .xlsx file using Go stdlib.
func WriteSimpleXLSX(path, sheetName string, headers []string, rows [][]string) error {
	if sheetName == "" {
		sheetName = "Sheet1"
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) error {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}
		_, err = w.Write([]byte(content))
		return err
	}
	_ = add("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)
	_ = add("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
	_ = add("xl/workbook.xml", fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="%s" sheetId="1" r:id="rId1"/></sheets></workbook>`, xmlEscape(sheetName)))
	_ = add("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)

	var sb strings.Builder
	sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`)
	writeRow := func(rIdx int, cells []string) {
		fmt.Fprintf(&sb, `<row r="%d">`, rIdx)
		for cIdx, val := range cells {
			ref := colLetters(cIdx) + strconv.Itoa(rIdx)
			if strings.HasPrefix(val, "=") {
				fmt.Fprintf(&sb, `<c r="%s"><f>%s</f></c>`, ref, xmlEscape(val[1:]))
			} else {
				fmt.Fprintf(&sb, `<c r="%s" t="inlineStr"><is><t>%s</t></is></c>`, ref, xmlEscape(val))
			}
		}
		sb.WriteString(`</row>`)
	}
	rNum := 1
	if len(headers) > 0 {
		writeRow(rNum, headers)
		rNum++
	}
	for _, r := range rows {
		writeRow(rNum, r)
		rNum++
	}
	sb.WriteString(`</sheetData></worksheet>`)
	_ = add("xl/worksheets/sheet1.xml", sb.String())
	if err := zw.Close(); err != nil {
		return err
	}
	return os.WriteFile(path, buf.Bytes(), 0o644)
}

func ReadXLSXPage(artifactID, path string, sheetIdx, offset, limit int) (protocol.SheetPreviewPage, error) {
	zr, err := zip.OpenReader(path)
	if err != nil {
		return protocol.SheetPreviewPage{}, err
	}
	defer zr.Close()
	files := make(map[string]*zip.File, len(zr.File))
	for _, f := range zr.File {
		files[strings.TrimPrefix(filepath.ToSlash(f.Name), "/")] = f
	}
	shared, err := parseSharedStrings(files["xl/sharedStrings.xml"])
	if err != nil {
		return protocol.SheetPreviewPage{}, err
	}
	rels := parseWorkbookRels(files["xl/_rels/workbook.xml.rels"])
	sheets := parseWorkbookSheets(files["xl/workbook.xml"])
	sheetNames := make([]string, 0, len(sheets))
	for _, s := range sheets {
		sheetNames = append(sheetNames, s.name)
	}
	if len(sheetNames) == 0 {
		sheetNames = []string{"Sheet1"}
	}
	if sheetIdx < 0 || sheetIdx >= len(sheetNames) {
		sheetIdx = 0
	}
	target := fmt.Sprintf("xl/worksheets/sheet%d.xml", sheetIdx+1)
	if sheetIdx < len(sheets) && sheets[sheetIdx].rID != "" {
		if resolved, ok := rels[sheets[sheetIdx].rID]; ok {
			target = resolved
		}
	}
	sf, ok := files[target]
	if !ok {
		return protocol.SheetPreviewPage{}, fmt.Errorf("missing worksheet %s", target)
	}
	rc, lr, err := openLimitedZipReader(sf)
	if err != nil {
		return protocol.SheetPreviewPage{}, err
	}
	defer rc.Close()
	allRows, err := parseSheetRows(lr, shared)
	if err != nil {
		return protocol.SheetPreviewPage{}, err
	}
	page := protocol.SheetPreviewPage{ArtifactID: artifactID, SheetNames: sheetNames, SheetIndex: sheetIdx, Offset: offset}
	if len(allRows) == 0 {
		return page, nil
	}
	page.Headers = allRows[0]
	data := allRows[1:]
	page.TotalRows = len(data)
	if offset < len(data) {
		end := min(len(data), offset+limit)
		page.Rows = data[offset:end]
	}
	return page, nil
}

func WriteSimpleDOCX(path, title, body string) error {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) error {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}
		_, err = w.Write([]byte(content))
		return err
	}
	_ = add("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`)
	_ = add("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`)
	var sb strings.Builder
	sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`)
	writeParagraph := func(text string, bold bool, halfPtSize int) {
		sb.WriteString(`<w:p><w:r>`)
		if bold || halfPtSize > 0 {
			sb.WriteString(`<w:rPr>`)
			if bold {
				sb.WriteString(`<w:b/>`)
			}
			if halfPtSize > 0 {
				fmt.Fprintf(&sb, `<w:sz w:val="%d"/><w:szCs w:val="%d"/>`, halfPtSize, halfPtSize)
			}
			sb.WriteString(`</w:rPr>`)
		}
		fmt.Fprintf(&sb, `<w:t xml:space="preserve">%s</w:t></w:r></w:p>`, xmlEscape(text))
	}
	if title != "" {
		writeParagraph(title, true, 32)
	}
	for _, rawLn := range strings.Split(body, "\n") {
		ln := strings.TrimRight(rawLn, "\r")
		trimmed := strings.TrimSpace(ln)
		switch {
		case strings.HasPrefix(trimmed, "### "):
			writeParagraph(strings.TrimSpace(strings.TrimPrefix(trimmed, "### ")), true, 24)
		case strings.HasPrefix(trimmed, "## "):
			writeParagraph(strings.TrimSpace(strings.TrimPrefix(trimmed, "## ")), true, 28)
		case strings.HasPrefix(trimmed, "# "):
			writeParagraph(strings.TrimSpace(strings.TrimPrefix(trimmed, "# ")), true, 32)
		default:
			writeParagraph(ln, false, 0)
		}
	}
	sb.WriteString(`</w:body></w:document>`)
	_ = add("word/document.xml", sb.String())
	if err := zw.Close(); err != nil {
		return err
	}
	return os.WriteFile(path, buf.Bytes(), 0o644)
}

// InspectUploadSummary returns bounded metadata and a <=300-rune head excerpt
// without loading multi-megabyte uploads into memory (reads at most 64 KiB).
func InspectUploadSummary(fullPath, origFilename, mime string) string {
	st, err := os.Stat(fullPath)
	if err != nil {
		return "文件不可读取"
	}
	size := st.Size()
	ext := strings.ToLower(filepath.Ext(origFilename))
	if ext == "" {
		ext = strings.ToLower(filepath.Ext(fullPath))
	}
	switch ext {
	case ".txt", ".md", ".markdown", ".csv", ".tsv", ".log", ".json", ".xml", ".html", ".htm", ".yaml", ".yml":
		b, err := readPrefixBytes(fullPath, 64*1024)
		if err != nil {
			return fmt.Sprintf("size=%d bytes", size)
		}
		b = bytes.TrimPrefix(b, []byte{0xEF, 0xBB, 0xBF})
		s := string(b)
		lines := strings.Count(s, "\n") + 1
		estLines := lines
		if int64(len(b)) < size && len(b) > 0 {
			estLines = int(float64(lines) * (float64(size) / float64(len(b))))
		}
		head := strings.TrimSpace(s)
		if ext == ".csv" || ext == ".tsv" {
			firstLine, _, _ := strings.Cut(head, "\n")
			return fmt.Sprintf("约 %d 行; 表头/前文: %s", estLines, clipRunes(firstLine, 260))
		}
		return fmt.Sprintf("约 %d 行; 头部摘录: %s", estLines, clipRunes(head, 260))
	case ".xlsx":
		pg, err := ReadXLSXPage("", fullPath, 0, 0, 3)
		if err != nil {
			return fmt.Sprintf("Excel 文件 (%d bytes)", size)
		}
		return fmt.Sprintf("sheets=%v, 首表表头=%v, 数据行数=%d", pg.SheetNames, pg.Headers, pg.TotalRows)
	case ".docx":
		txt, err := ExtractDOCXText(fullPath)
		if err != nil {
			return fmt.Sprintf("Word 文档 (%d bytes)", size)
		}
		return fmt.Sprintf("Word 摘录: %s", clipRunes(txt, 260))
	case ".pdf":
		txt, pages, err := ExtractPDFText(fullPath)
		if err != nil {
			return fmt.Sprintf("PDF 文档 (%d bytes)", size)
		}
		return fmt.Sprintf("约 %d 页; 摘录: %s", pages, clipRunes(txt, 260))
	default:
		if strings.HasPrefix(strings.ToLower(mime), "text/") {
			b, err := readPrefixBytes(fullPath, 64*1024)
			if err == nil {
				return fmt.Sprintf("头部摘录: %s", clipRunes(string(bytes.TrimPrefix(b, []byte{0xEF, 0xBB, 0xBF})), 260))
			}
		}
		return fmt.Sprintf("二进制/附件 (%d bytes, %s)", size, mime)
	}
}

func clipRunes(s string, maxChars int) string {
	s = strings.Join(strings.Fields(s), " ")
	r := []rune(s)
	if len(r) <= maxChars {
		return s
	}
	return string(r[:maxChars]) + "…"
}

// SearchFileStream performs streaming keyword search (1 MiB line scanner) for
// text/csv/log/md/json files or paragraph/row filtering for docx/xlsx/pdf,
// capping returned text at maxOutRunes (default 8,000).
func SearchFileStream(fullPath, origFilename, mime, query string, maxOutRunes int) (string, error) {
	if maxOutRunes <= 0 {
		maxOutRunes = 8000
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return "", fmt.Errorf("query must not be empty")
	}
	ext := strings.ToLower(filepath.Ext(origFilename))
	if ext == "" {
		ext = strings.ToLower(filepath.Ext(fullPath))
	}
	if ext == ".docx" || ext == ".xlsx" || ext == ".pdf" {
		content, err := ExtractFileForLLM(fullPath, origFilename, mime, 200_000)
		if err != nil {
			return "", err
		}
		return filterLinesByQuery(strings.NewReader(content), q, maxOutRunes)
	}
	f, err := os.Open(fullPath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	return filterLinesByQuery(f, q, maxOutRunes)
}

func filterLinesByQuery(r io.Reader, lowerQuery string, maxOutRunes int) (string, error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	var sb strings.Builder
	hits := 0
	lineNo := 0
	runeCount := 0
	var prevLine string
	for sc.Scan() {
		lineNo++
		ln := strings.TrimPrefix(sc.Text(), "\xEF\xBB\xBF")
		if strings.Contains(strings.ToLower(ln), lowerQuery) {
			hits++
			if prevLine != "" && hits <= 5 {
				ctxLine := fmt.Sprintf("[L%d ctx] %s\n", lineNo-1, clipRunes(prevLine, 200))
				sb.WriteString(ctxLine)
				runeCount += utf8.RuneCountInString(ctxLine)
			}
			hitLine := fmt.Sprintf("[L%d] %s\n", lineNo, ln)
			sb.WriteString(hitLine)
			runeCount += utf8.RuneCountInString(hitLine)
			if runeCount >= maxOutRunes {
				break
			}
		}
		prevLine = ln
	}
	if err := sc.Err(); err != nil && hits == 0 {
		return "", err
	}
	if hits == 0 {
		return fmt.Sprintf("未找到包含 %q 的行（共扫描 %d 行）。", lowerQuery, lineNo), nil
	}
	out := strings.TrimSpace(sb.String())
	if len([]rune(out)) > maxOutRunes {
		out = string([]rune(out)[:maxOutRunes]) + "\n... [命中结果已截断]"
	}
	return fmt.Sprintf("共命中 %d 处（已扫描 %d 行）：\n%s", hits, lineNo, out), nil
}

// ReadTextLineRange reads a 0-indexed line window [offset, offset+limit) via streaming scanner.
func ReadTextLineRange(fullPath string, offset, limit int) (string, error) {
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 || limit > 400 {
		limit = 80
	}
	f, err := os.Open(fullPath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	var sb strings.Builder
	idx := 0
	kept := 0
	runeCount := 0
	for sc.Scan() {
		if idx >= offset && kept < limit {
			line := fmt.Sprintf("%d: %s\n", idx+1, strings.TrimPrefix(sc.Text(), "\xEF\xBB\xBF"))
			sb.WriteString(line)
			runeCount += utf8.RuneCountInString(line)
			kept++
			if runeCount >= 12000 {
				break
			}
		}
		idx++
	}
	if kept == 0 {
		return fmt.Sprintf("已到达文件末尾（总行数 %d，offset=%d）。", idx, offset), nil
	}
	return fmt.Sprintf("行范围 %d-%d（总扫描 %d 行）：\n%s", offset+1, offset+kept, idx, strings.TrimSpace(sb.String())), nil
}

func openLimitedZipReader(f *zip.File) (io.ReadCloser, io.Reader, error) {
	if f.UncompressedSize64 > uint64(maxZipEntryBytes) {
		return nil, nil, fmt.Errorf("zip entry exceeds %d MiB decompressed limit (possible zip bomb)", maxZipEntryBytes>>20)
	}
	rc, err := f.Open()
	if err != nil {
		return nil, nil, err
	}
	return rc, &limitedReadDetector{r: rc, remaining: maxZipEntryBytes}, nil
}

type limitedReadDetector struct {
	r         io.Reader
	remaining int64
}

func (l *limitedReadDetector) Read(p []byte) (int, error) {
	if l.remaining <= 0 {
		var probe [1]byte
		n, err := l.r.Read(probe[:])
		if n > 0 {
			return 0, fmt.Errorf("zip entry exceeds %d MiB decompressed limit (possible zip bomb)", maxZipEntryBytes>>20)
		}
		if err != nil {
			return 0, err
		}
		return 0, io.EOF
	}
	if int64(len(p)) > l.remaining {
		p = p[:l.remaining]
	}
	n, err := l.r.Read(p)
	l.remaining -= int64(n)
	return n, err
}

func ExtractDOCXText(path string) (string, error) {
	zr, err := zip.OpenReader(path)
	if err != nil {
		return "", err
	}
	defer zr.Close()
	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			rc, lr, err := openLimitedZipReader(f)
			if err != nil {
				return "", err
			}
			defer rc.Close()
			dec := xml.NewDecoder(lr)
			var out strings.Builder
			inT := false
			for {
				tok, err := dec.Token()
				if err == io.EOF {
					break
				}
				if err != nil {
					return "", err
				}
				switch t := tok.(type) {
				case xml.StartElement:
					if t.Name.Local == "t" {
						inT = true
					}
				case xml.EndElement:
					if t.Name.Local == "t" {
						inT = false
					} else if t.Name.Local == "p" {
						out.WriteByte('\n')
					}
				case xml.CharData:
					if inT {
						if out.Len()+len(t) > maxDocOutputBytes {
							return "", fmt.Errorf("DOCX extracted text exceeds %d MiB limit", maxDocOutputBytes>>20)
						}
						out.Write(t)
					}
				}
			}
			return strings.TrimSpace(out.String()), nil
		}
	}
	return "", fmt.Errorf("word/document.xml not found")
}

// WriteSimplePDF writes a valid minimal PDF containing ASCII/latin lines using Helvetica.
func WriteSimplePDF(path, title string, lines []string) error {
	all := make([]string, 0, len(lines)+1)
	if title != "" {
		all = append(all, title)
	}
	all = append(all, lines...)
	var stream strings.Builder
	stream.WriteString("BT /F1 12 Tf 50 750 Td 16 TL\n")
	for _, ln := range all {
		esc := strings.ReplaceAll(strings.ReplaceAll(ln, "\\", "\\\\"), "(", "\\(")
		esc = strings.ReplaceAll(esc, ")", "\\)")
		fmt.Fprintf(&stream, "(%s) Tj T*\n", esc)
	}
	stream.WriteString("ET")
	sd := stream.String()

	objs := []string{
		"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
		"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
		"3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >> endobj\n",
		"4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
		fmt.Sprintf("5 0 obj << /Length %d >> stream\n%s\nendstream endobj\n", len(sd), sd),
	}
	var out bytes.Buffer
	out.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objs))
	for i, o := range objs {
		offsets[i] = out.Len()
		out.WriteString(o)
	}
	xref := out.Len()
	fmt.Fprintf(&out, "xref\n0 %d\n0000000000 65535 f \n", len(objs)+1)
	for _, off := range offsets {
		fmt.Fprintf(&out, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&out, "trailer << /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objs)+1, xref)
	return os.WriteFile(path, out.Bytes(), 0o644)
}

var pdfPageRe = regexp.MustCompile(`/Type\s*/Page\b`)
var pdfParenRe = regexp.MustCompile(`\(([^()\\]*(?:\\.[^()\\]*)*)\)`)

func ExtractPDFText(path string) (string, uint32, error) {
	b, err := readPrefixBytes(path, maxPDFReadBytes)
	if err != nil {
		return "", 0, err
	}
	if !bytes.HasPrefix(b, []byte("%PDF-")) {
		return "", 0, fmt.Errorf("invalid PDF header")
	}
	pages := uint32(len(pdfPageRe.FindAll(b, -1)))
	if pages == 0 {
		pages = 1
	}
	matches := pdfParenRe.FindAllSubmatch(b, -1)
	var sb strings.Builder
	for _, m := range matches {
		s := string(m[1])
		s = strings.ReplaceAll(strings.ReplaceAll(s, `\(`, `(`), `\)`, `)`)
		if strings.TrimSpace(s) != "" {
			if sb.Len()+len(s)+1 > maxPDFOutputBytes {
				break
			}
			sb.WriteString(s)
			sb.WriteByte('\n')
		}
	}
	return strings.TrimSpace(sb.String()), pages, nil
}

type workbookSheetRef struct {
	name string
	rID  string
}

func parseWorkbookRels(f *zip.File) map[string]string {
	out := map[string]string{}
	if f == nil {
		return out
	}
	rc, lr, err := openLimitedZipReader(f)
	if err != nil {
		return out
	}
	defer rc.Close()
	dec := xml.NewDecoder(lr)
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		if se, ok := tok.(xml.StartElement); ok && se.Name.Local == "Relationship" {
			var id, target string
			for _, a := range se.Attr {
				switch a.Name.Local {
				case "Id":
					id = a.Value
				case "Target":
					target = strings.TrimPrefix(filepath.ToSlash(a.Value), "/")
				}
			}
			if id != "" && target != "" {
				if !strings.HasPrefix(target, "xl/") {
					target = "xl/" + target
				}
				out[id] = target
			}
		}
	}
	return out
}

func parseSharedStrings(f *zip.File) ([]string, error) {
	if f == nil {
		return nil, nil
	}
	rc, lr, err := openLimitedZipReader(f)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	dec := xml.NewDecoder(lr)
	var out []string
	var cur strings.Builder
	totalBytes := 0
	inT := false
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if t.Name.Local == "si" {
				cur.Reset()
			} else if t.Name.Local == "t" {
				inT = true
			}
		case xml.EndElement:
			if t.Name.Local == "t" {
				inT = false
			} else if t.Name.Local == "si" {
				if len(out) >= maxXLSXSharedStrings {
					return nil, fmt.Errorf("XLSX sharedStrings exceeds %d entries limit", maxXLSXSharedStrings)
				}
				s := cur.String()
				totalBytes += len(s)
				if totalBytes > maxDocOutputBytes {
					return nil, fmt.Errorf("XLSX sharedStrings exceeds %d MiB limit", maxDocOutputBytes>>20)
				}
				out = append(out, s)
			}
		case xml.CharData:
			if inT {
				cur.Write(t)
			}
		}
	}
	return out, nil
}

func parseWorkbookSheets(f *zip.File) []workbookSheetRef {
	if f == nil {
		return nil
	}
	rc, lr, err := openLimitedZipReader(f)
	if err != nil {
		return nil
	}
	defer rc.Close()
	dec := xml.NewDecoder(lr)
	var out []workbookSheetRef
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		if se, ok := tok.(xml.StartElement); ok && se.Name.Local == "sheet" {
			var sr workbookSheetRef
			for _, a := range se.Attr {
				if a.Name.Local == "name" {
					sr.name = a.Value
				} else if a.Name.Local == "id" {
					sr.rID = a.Value
				}
			}
			out = append(out, sr)
		}
	}
	return out
}

func colIndexFromRef(cellRef string) int {
	idx := 0
	letters := 0
	for i := 0; i < len(cellRef); i++ {
		c := cellRef[i]
		if c >= 'a' && c <= 'z' {
			c -= 'a' - 'A'
		}
		if c < 'A' || c > 'Z' {
			break
		}
		idx = idx*26 + int(c-'A'+1)
		letters++
	}
	if letters == 0 {
		return -1
	}
	return idx - 1
}

func parseSheetRows(r io.Reader, shared []string) ([][]string, error) {
	lr := &limitedReadDetector{r: r, remaining: maxZipEntryBytes}
	dec := xml.NewDecoder(lr)
	var rows [][]string
	var curRow []string
	var cellType string
	var cellRef string
	var inV, inT, inF bool
	var valBuf strings.Builder
	totalBytes := 0
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "row":
				curRow = nil
			case "c":
				cellType = ""
				cellRef = ""
				valBuf.Reset()
				for _, a := range t.Attr {
					switch a.Name.Local {
					case "t":
						cellType = a.Value
					case "r":
						cellRef = a.Value
					}
				}
			case "v":
				inV = true
			case "t":
				inT = true
			case "f":
				inF = true
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "v":
				inV = false
			case "t":
				inT = false
			case "f":
				inF = false
			case "c":
				v := valBuf.String()
				if cellType == "s" {
					if idx, err := strconv.Atoi(v); err == nil && idx >= 0 && idx < len(shared) {
						v = shared[idx]
					}
				}
				totalBytes += len(v)
				if totalBytes > maxDocOutputBytes {
					return nil, fmt.Errorf("XLSX extracted content exceeds %d MiB limit", maxDocOutputBytes>>20)
				}
				if colIdx := colIndexFromRef(cellRef); colIdx >= 0 && colIdx < 1024 {
					for len(curRow) < colIdx {
						curRow = append(curRow, "")
					}
					if len(curRow) == colIdx {
						curRow = append(curRow, v)
					} else {
						curRow[colIdx] = v
					}
				} else {
					curRow = append(curRow, v)
				}
			case "row":
				if len(rows) >= maxXLSXRows {
					return nil, fmt.Errorf("XLSX row count exceeds %d limit", maxXLSXRows)
				}
				rows = append(rows, curRow)
			}
		case xml.CharData:
			if inV || inT {
				if valBuf.Len()+len(t) > maxDocOutputBytes {
					return nil, fmt.Errorf("XLSX cell content exceeds %d MiB limit", maxDocOutputBytes>>20)
				}
				valBuf.Write(t)
			} else if inF && valBuf.Len() == 0 {
				valBuf.WriteByte('=')
				valBuf.Write(t)
			}
		}
	}
	return rows, nil
}

func colLetters(idx int) string {
	s := ""
	idx++
	for idx > 0 {
		rem := (idx - 1) % 26
		s = string(rune('A'+rem)) + s
		idx = (idx - 1) / 26
	}
	return s
}

func xmlEscape(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}
