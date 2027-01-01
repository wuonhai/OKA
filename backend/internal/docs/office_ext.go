package docs

import (
	"archive/zip"
	"encoding/xml"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// ---------- Full-Sheet Streaming XLSX Search & Summary ----------

func resolveXLSXSheets(zr *zip.Reader) (map[string]*zip.File, []string, []workbookSheetRef, map[string]string) {
	files := make(map[string]*zip.File, len(zr.File))
	for _, f := range zr.File {
		files[strings.TrimPrefix(filepath.ToSlash(f.Name), "/")] = f
	}
	rels := parseWorkbookRels(files["xl/_rels/workbook.xml.rels"])
	sheets := parseWorkbookSheets(files["xl/workbook.xml"])
	sheetNames := make([]string, 0, len(sheets))
	for i, s := range sheets {
		n := s.name
		if n == "" {
			n = fmt.Sprintf("Sheet%d", i+1)
		}
		sheetNames = append(sheetNames, n)
	}
	if len(sheetNames) == 0 {
		sheetNames = []string{"Sheet1"}
		sheets = []workbookSheetRef{{name: "Sheet1"}}
	}
	return files, sheetNames, sheets, rels
}

func streamSheetRows(f *zip.File, shared []string, fn func(rowNum int, cells []string) bool) (int, error) {
	rc, lr, err := openLimitedZipReader(f)
	if err != nil {
		return 0, err
	}
	defer rc.Close()
	dec := xml.NewDecoder(lr)
	var curRow []string
	var rowNum, seen int
	var cellType, cellRef string
	var inV, inT, inF bool
	var valBuf, formula strings.Builder
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return seen, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "row":
				curRow = nil
				rowNum = seen + 1
				for _, a := range t.Attr {
					if a.Name.Local == "r" {
						if parsed, perr := strconv.Atoi(a.Value); perr == nil && parsed > 0 {
							rowNum = parsed
						}
					}
				}
			case "c":
				cellType = ""
				cellRef = ""
				valBuf.Reset()
				formula.Reset()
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
				// Prefer a cached formula result. Never evaluate workbook expressions.
				if v == "" && formula.Len() > 0 {
					v = "=" + formula.String()
				}
				if cellType == "s" {
					if idx, ierr := strconv.Atoi(v); ierr == nil && idx >= 0 && idx < len(shared) {
						v = shared[idx]
					}
				}
				colIdx := colIndexFromRef(cellRef)
				if colIdx >= 1024 || (colIdx < 0 && len(curRow) >= 1024) {
					return seen, fmt.Errorf("工作表超出 1024 列预览限制")
				}
				if colIdx >= 0 {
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
				seen++
				if fn != nil && !fn(rowNum, curRow) {
					return seen, nil
				}
				if seen >= maxXLSXRows {
					return seen, nil
				}
			}
		case xml.CharData:
			if inV || inT || inF {
				if valBuf.Len()+formula.Len()+len(t) > maxDocOutputBytes {
					return seen, fmt.Errorf("工作表单元格内容过大")
				}
				if inF {
					formula.Write(t)
				} else {
					valBuf.Write(t)
				}
			}
		}
	}
	return seen, nil
}

// SearchXLSX streams ALL worksheets and ALL rows (up to maxXLSXRows=100,000 per sheet)
// without any 5-sheet or 200-row truncation.
func SearchXLSX(fullPath, query string, maxOutRunes int) (string, error) {
	if maxOutRunes <= 0 {
		maxOutRunes = 8000
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return "", fmt.Errorf("query must not be empty")
	}
	zr, err := zip.OpenReader(fullPath)
	if err != nil {
		return "", err
	}
	defer zr.Close()
	files, sheetNames, sheets, rels := resolveXLSXSheets(&zr.Reader)
	shared, err := parseSharedStrings(files["xl/sharedStrings.xml"])
	if err != nil {
		return "", err
	}

	var sb strings.Builder
	hits := 0
	totalRows := 0
	runesUsed := 0
	sheetsScanned := 0
	for i, sr := range sheets {
		target := fmt.Sprintf("xl/worksheets/sheet%d.xml", i+1)
		if sr.rID != "" {
			if resolved, ok := rels[sr.rID]; ok {
				target = resolved
			}
		}
		sf, ok := files[target]
		if !ok {
			continue
		}
		sheetsScanned++
		sName := sheetNames[i]
		rowsSeen, serr := streamSheetRows(sf, shared, func(rowNum int, cells []string) bool {
			line := strings.Join(cells, " | ")
			if strings.Contains(strings.ToLower(line), q) {
				hits++
				if runesUsed < maxOutRunes {
					entry := fmt.Sprintf("[Sheet: %s | Row %d] %s\n", sName, rowNum, clipRunes(line, 360))
					sb.WriteString(entry)
					runesUsed += utf8.RuneCountInString(entry)
				}
			}
			return true
		})
		if serr != nil && hits == 0 && totalRows == 0 {
			return "", serr
		}
		totalRows += rowsSeen
	}
	if hits == 0 {
		return fmt.Sprintf("未找到包含 %q 的单元格（共扫描全部 %d 个工作表、%d 行）。", query, sheetsScanned, totalRows), nil
	}
	out := strings.TrimSpace(sb.String())
	if r := []rune(out); len(r) > maxOutRunes {
		out = string(r[:maxOutRunes]) + "\n... [命中结果已截断]"
	}
	return fmt.Sprintf("共命中 %d 处（共扫描全部 %d 个工作表、%d 行）：\n%s", hits, sheetsScanned, totalRows, out), nil
}

// InspectXLSXSummary reports EVERY worksheet name and exact row count.
func InspectXLSXSummary(fullPath string) (string, error) {
	zr, err := zip.OpenReader(fullPath)
	if err != nil {
		return "", err
	}
	defer zr.Close()
	files, sheetNames, sheets, rels := resolveXLSXSheets(&zr.Reader)
	shared, err := parseSharedStrings(files["xl/sharedStrings.xml"])
	if err != nil {
		return "", err
	}
	parts := make([]string, 0, len(sheets))
	totalRows := 0
	for i, sr := range sheets {
		target := fmt.Sprintf("xl/worksheets/sheet%d.xml", i+1)
		if sr.rID != "" {
			if resolved, ok := rels[sr.rID]; ok {
				target = resolved
			}
		}
		sf, ok := files[target]
		if !ok {
			continue
		}
		cnt, _ := streamSheetRows(sf, shared, nil)
		totalRows += cnt
		parts = append(parts, fmt.Sprintf("%s (%d行)", sheetNames[i], cnt))
	}
	return fmt.Sprintf("Excel 共 %d 个工作表、%d 行: %s", len(parts), totalRows, strings.Join(parts, ", ")), nil
}

// ---------- Enhanced DOCX Parser (tables, headings, headers/footers/footnotes) ----------

func parseDOCXXMLPart(f *zip.File, out *strings.Builder) error {
	rc, lr, err := openLimitedZipReader(f)
	if err != nil {
		return err
	}
	defer rc.Close()
	dec := xml.NewDecoder(lr)
	var (
		inT       bool
		inTable   bool
		inCell    bool
		tableRows [][]string
		curRow    []string
		cellBuf   strings.Builder
		paraBuf   strings.Builder
		paraStyle string
	)
	flushTable := func() {
		if len(tableRows) == 0 {
			return
		}
		cols := 0
		for _, r := range tableRows {
			if len(r) > cols {
				cols = len(r)
			}
		}
		if cols == 0 {
			tableRows = nil
			return
		}
		writeMDRow := func(r []string) {
			cells := make([]string, cols)
			for i := 0; i < cols; i++ {
				if i < len(r) {
					cells[i] = strings.ReplaceAll(strings.TrimSpace(r[i]), "|", `\|`)
				}
			}
			line := "| " + strings.Join(cells, " | ") + " |\n"
			if out.Len()+len(line) <= maxDocOutputBytes {
				out.WriteString(line)
			}
		}
		writeMDRow(tableRows[0])
		seps := make([]string, cols)
		for i := range seps {
			seps[i] = "---"
		}
		sepLine := "| " + strings.Join(seps, " | ") + " |\n"
		if out.Len()+len(sepLine) <= maxDocOutputBytes {
			out.WriteString(sepLine)
		}
		for _, r := range tableRows[1:] {
			writeMDRow(r)
		}
		out.WriteByte('\n')
		tableRows = nil
	}
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "tbl":
				inTable = true
				tableRows = nil
			case "tr":
				if inTable {
					curRow = nil
				}
			case "tc":
				if inTable {
					inCell = true
					cellBuf.Reset()
				}
			case "p":
				if !inCell {
					paraBuf.Reset()
					paraStyle = ""
				}
			case "pStyle":
				if !inCell {
					for _, a := range t.Attr {
						if a.Name.Local == "val" {
							paraStyle = strings.ToLower(a.Value)
						}
					}
				}
			case "t":
				inT = true
			case "br":
				if inCell {
					if cellBuf.Len() > 0 && !strings.HasSuffix(cellBuf.String(), " ") {
						cellBuf.WriteByte(' ')
					}
				} else {
					paraBuf.WriteByte('\n')
				}
			case "tab":
				if inCell {
					cellBuf.WriteByte(' ')
				} else {
					paraBuf.WriteByte('\t')
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inT = false
			case "p":
				if inCell {
					if cellBuf.Len() > 0 && !strings.HasSuffix(cellBuf.String(), " ") {
						cellBuf.WriteByte(' ')
					}
				} else {
					line := paraBuf.String()
					prefix := ""
					switch paraStyle {
					case "heading1", "1":
						prefix = "# "
					case "heading2", "2":
						prefix = "## "
					case "heading3", "3":
						prefix = "### "
					}
					if strings.TrimSpace(line) != "" || prefix != "" {
						full := prefix + line + "\n"
						if out.Len()+len(full) > maxDocOutputBytes {
							return fmt.Errorf("DOCX extracted text exceeds %d MiB limit", maxDocOutputBytes>>20)
						}
						out.WriteString(full)
					}
					paraBuf.Reset()
					paraStyle = ""
				}
			case "tc":
				if inTable {
					curRow = append(curRow, strings.TrimSpace(cellBuf.String()))
					inCell = false
				}
			case "tr":
				if inTable && len(curRow) > 0 {
					tableRows = append(tableRows, curRow)
				}
			case "tbl":
				if inTable {
					flushTable()
					inTable = false
				}
			}
		case xml.CharData:
			if inT {
				if inCell {
					if cellBuf.Len()+len(t) <= maxDocOutputBytes {
						cellBuf.Write(t)
					}
				} else {
					if paraBuf.Len()+len(t) <= maxDocOutputBytes {
						paraBuf.Write(t)
					}
				}
			}
		}
	}
	return nil
}

var (
	docxHeaderRe = regexp.MustCompile(`^word/header\d*\.xml$`)
	docxFooterRe = regexp.MustCompile(`^word/footer\d*\.xml$`)
)

func ExtractDOCXText(path string) (string, error) {
	zr, err := zip.OpenReader(path)
	if err != nil {
		return "", err
	}
	defer zr.Close()
	var headers, footers []*zip.File
	var docFile, footnotesFile *zip.File
	for _, f := range zr.File {
		name := strings.TrimPrefix(filepath.ToSlash(f.Name), "/")
		switch {
		case name == "word/document.xml":
			docFile = f
		case name == "word/footnotes.xml":
			footnotesFile = f
		case docxHeaderRe.MatchString(name):
			headers = append(headers, f)
		case docxFooterRe.MatchString(name):
			footers = append(footers, f)
		}
	}
	if docFile == nil {
		return "", fmt.Errorf("word/document.xml not found")
	}
	sort.Slice(headers, func(i, j int) bool { return headers[i].Name < headers[j].Name })
	sort.Slice(footers, func(i, j int) bool { return footers[i].Name < footers[j].Name })

	var out strings.Builder
	for _, hf := range headers {
		var tmp strings.Builder
		if parseDOCXXMLPart(hf, &tmp) == nil && strings.TrimSpace(tmp.String()) != "" {
			out.WriteString(strings.TrimSpace(tmp.String()))
			out.WriteString("\n\n")
		}
	}
	if err := parseDOCXXMLPart(docFile, &out); err != nil {
		return "", err
	}
	if footnotesFile != nil {
		var tmp strings.Builder
		if parseDOCXXMLPart(footnotesFile, &tmp) == nil && strings.TrimSpace(tmp.String()) != "" {
			out.WriteString("\n[脚注]\n")
			out.WriteString(strings.TrimSpace(tmp.String()))
			out.WriteByte('\n')
		}
	}
	for _, ff := range footers {
		var tmp strings.Builder
		if parseDOCXXMLPart(ff, &tmp) == nil && strings.TrimSpace(tmp.String()) != "" {
			out.WriteByte('\n')
			out.WriteString(strings.TrimSpace(tmp.String()))
			out.WriteByte('\n')
		}
	}
	return strings.TrimSpace(out.String()), nil
}

// ReadDOCXLineRange paginates extracted DOCX text by 0-based line offset & limit.
func ReadDOCXLineRange(path string, offset, limit int) (string, error) {
	return ReadWordLineRange(path, ".docx", offset, limit)
}

func ReadWordLineRange(path, ext string, offset, limit int) (string, error) {
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 || limit > 400 {
		limit = 80
	}
	txt, err := wordText(path, ext)
	if err != nil {
		return "", err
	}
	lines := strings.Split(txt, "\n")
	if offset >= len(lines) {
		return fmt.Sprintf("已到达文档末尾（总行数 %d，offset=%d）。", len(lines), offset), nil
	}
	end := min(len(lines), offset+limit)
	var sb strings.Builder
	const maxOut = 14000
	shown := 0
	for i := offset; i < end; i++ {
		ln := fmt.Sprintf("%d: %s\n", i+1, lines[i])
		if shown > 0 && utf8.RuneCountInString(sb.String())+utf8.RuneCountInString(ln) > maxOut {
			break
		}
		sb.WriteString(ln)
		shown++
	}
	out := strings.TrimSpace(sb.String())
	if offset+shown < len(lines) {
		out += fmt.Sprintf("\n\n（行范围 %d-%d，共 %d 行；继续翻页请传 offset=%d, limit=%d。）", offset+1, offset+shown, len(lines), offset+shown, limit)
	}
	return out, nil
}

// ---------- Pure-Go PPTX Parser (natural slide order + speaker notes) ----------

type PPTXSlide struct {
	Number int
	Text   string
	Notes  string
}

var (
	pptxSlideRe = regexp.MustCompile(`^ppt/slides/slide(\d+)\.xml$`)
	pptxNotesRe = regexp.MustCompile(`^ppt/notesSlides/notesSlide(\d+)\.xml$`)
)

func extractDrawingMLText(f *zip.File) (string, error) {
	rc, lr, err := openLimitedZipReader(f)
	if err != nil {
		return "", err
	}
	defer rc.Close()
	dec := xml.NewDecoder(lr)
	var sb strings.Builder
	var para strings.Builder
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
			switch t.Name.Local {
			case "p":
				para.Reset()
			case "t":
				inT = true
			case "br":
				para.WriteByte('\n')
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inT = false
			case "p":
				if s := strings.TrimSpace(para.String()); s != "" {
					if sb.Len()+len(s)+1 > maxDocOutputBytes {
						return "", fmt.Errorf("PPTX extracted text exceeds %d MiB limit", maxDocOutputBytes>>20)
					}
					sb.WriteString(s)
					sb.WriteByte('\n')
				}
				para.Reset()
			}
		case xml.CharData:
			if inT {
				para.Write(t)
			}
		}
	}
	return strings.TrimSpace(sb.String()), nil
}

// ExtractPPTXSlides reads all PPTX slides in natural numeric order (slide1, slide2, ..., slide10)
// together with matching speaker notes when present.
func ExtractPPTXSlides(path string) ([]PPTXSlide, error) {
	zr, err := zip.OpenReader(path)
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	type numberedFile struct {
		num int
		f   *zip.File
	}
	var slideFiles []numberedFile
	notesByNum := map[int]*zip.File{}
	for _, f := range zr.File {
		name := strings.TrimPrefix(filepath.ToSlash(f.Name), "/")
		if m := pptxSlideRe.FindStringSubmatch(name); m != nil {
			if n, err := strconv.Atoi(m[1]); err == nil {
				slideFiles = append(slideFiles, numberedFile{num: n, f: f})
			}
		} else if m := pptxNotesRe.FindStringSubmatch(name); m != nil {
			if n, err := strconv.Atoi(m[1]); err == nil {
				notesByNum[n] = f
			}
		}
	}
	if len(slideFiles) == 0 {
		return nil, fmt.Errorf("no slides found in PPTX")
	}
	sort.Slice(slideFiles, func(i, j int) bool { return slideFiles[i].num < slideFiles[j].num })
	out := make([]PPTXSlide, 0, len(slideFiles))
	for _, sf := range slideFiles {
		txt, err := extractDrawingMLText(sf.f)
		if err != nil {
			return nil, err
		}
		notes := ""
		if nf, ok := notesByNum[sf.num]; ok {
			notes, _ = extractDrawingMLText(nf)
		}
		out = append(out, PPTXSlide{Number: sf.num, Text: txt, Notes: notes})
	}
	return out, nil
}

func ExtractPPTXText(path string) (string, error) {
	slides, err := ExtractPPTXSlides(path)
	if err != nil {
		return "", err
	}
	var sb strings.Builder
	for i, s := range slides {
		if i > 0 {
			sb.WriteString("\n\n")
		}
		fmt.Fprintf(&sb, "=== Slide %d / %d ===\n%s", s.Number, len(slides), s.Text)
		if strings.TrimSpace(s.Notes) != "" {
			sb.WriteString("\n[演讲者备注] ")
			sb.WriteString(strings.TrimSpace(s.Notes))
		}
	}
	return strings.TrimSpace(sb.String()), nil
}

func ReadPPTXSlideRange(path string, offset, limit int) (string, error) {
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 || limit > 15 {
		limit = 5
	}
	slides, err := ExtractPPTXSlides(path)
	if err != nil {
		return "", err
	}
	total := len(slides)
	if offset >= total {
		return fmt.Sprintf("已到达幻灯片末尾（共 %d 页，offset=%d）。", total, offset), nil
	}
	end := min(total, offset+limit)
	var sb strings.Builder
	const maxOut = 14000
	shown := 0
	for i := offset; i < end; i++ {
		s := slides[i]
		block := fmt.Sprintf("=== Slide %d / %d ===\n%s", s.Number, total, s.Text)
		if strings.TrimSpace(s.Notes) != "" {
			block += "\n[演讲者备注] " + strings.TrimSpace(s.Notes)
		}
		block += "\n\n"
		if shown > 0 && utf8.RuneCountInString(sb.String())+utf8.RuneCountInString(block) > maxOut {
			break
		}
		sb.WriteString(block)
		shown++
	}
	out := strings.TrimSpace(sb.String())
	if r := []rune(out); len(r) > maxOut {
		out = string(r[:maxOut]) + "\n... [单次输出已截断]"
	}
	nextOff := offset + shown
	if nextOff < total {
		out += fmt.Sprintf("\n\n（已显示第 %d-%d 页幻灯片，共 %d 页；继续翻页请传 offset=%d, limit=%d。）", offset+1, nextOff, total, nextOff, limit)
	}
	return out, nil
}

func SearchPPTX(path, query string, maxOutRunes int) (string, error) {
	if maxOutRunes <= 0 {
		maxOutRunes = 8000
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return "", fmt.Errorf("query must not be empty")
	}
	slides, err := ExtractPPTXSlides(path)
	if err != nil {
		return "", err
	}
	var sb strings.Builder
	hits := 0
	runesUsed := 0
	for _, s := range slides {
		combined := s.Text
		if strings.TrimSpace(s.Notes) != "" {
			combined += "\n[演讲者备注] " + s.Notes
		}
		for _, ln := range strings.Split(combined, "\n") {
			if strings.Contains(strings.ToLower(ln), q) {
				hits++
				entry := fmt.Sprintf("[Slide %d] %s\n", s.Number, clipRunes(ln, 300))
				sb.WriteString(entry)
				runesUsed += utf8.RuneCountInString(entry)
				if runesUsed >= maxOutRunes {
					break
				}
			}
		}
		if runesUsed >= maxOutRunes {
			break
		}
	}
	if hits == 0 {
		return fmt.Sprintf("未找到包含 %q 的内容（共扫描全部 %d 页幻灯片）。", query, len(slides)), nil
	}
	out := strings.TrimSpace(sb.String())
	if r := []rune(out); len(r) > maxOutRunes {
		out = string(r[:maxOutRunes]) + "\n... [命中结果已截断]"
	}
	return fmt.Sprintf("共命中 %d 处（共扫描全部 %d 页幻灯片）：\n%s", hits, len(slides), out), nil
}
