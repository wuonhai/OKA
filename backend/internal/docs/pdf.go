package docs

import (
	"bytes"
	"fmt"
	"os"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/coregx/gxpdf"
)

const (
	maxPDFImageBytes = 4 * 1024 * 1024
	maxPDFImagesCap  = 4
)

type PDFPage struct {
	Number int
	Text   string
}

type ExtractedImage struct {
	MimeType string
	Data     []byte
}

type PDFExtractResult struct {
	Pages          []PDFPage
	PageCount      uint32
	HasTextLayer   bool
	IsScanned      bool
	EmbeddedImages int
}

var (
	pdfImgObjRe    = regexp.MustCompile(`/Subtype\s*/Image\b`)
	pdfDCTFilterRe = regexp.MustCompile(`/Filter\s*(?:/DCTDecode|\[\s*/DCTDecode\b)`)
	pdfStreamTag   = []byte("stream")
	pdfEndStream   = []byte("endstream")
	pdfFFFDTokenRe = regexp.MustCompile(`[A-Za-z]*\x{fffd}[A-Za-z]*`)

	pdfLigatureReplacer = strings.NewReplacer(
		"\uFB00", "ff",
		"\uFB01", "fi",
		"\uFB02", "fl",
		"\uFB03", "ffi",
		"\uFB04", "ffl",
		"\uFB05", "st",
		"\uFB06", "st",
		"\u00A0", " ",
	)
)

type pdfFFFDRule struct {
	needle string
	repl   string
}

// Ordered from most-specific stems to shorter word stems so ligatures collapsed
// to U+FFFD by gxpdf's single-rune ToUnicode decoding are restored cleanly.
var pdfFFFDRules = []pdfFFFDRule{
	// ffl / ffi
	{"o\ufffdline", "offline"},
	{"o\ufffdine", "offline"},
	{"o\ufffdoad", "offload"},
	{"su\ufffdce", "suffice"},
	{"su\ufffdc", "suffic"},
	{"e\ufffdcien", "efficien"},
	{"o\ufffdce", "office"},
	{"tra\ufffdc", "traffic"},
	{"di\ufffdcult", "difficult"},
	{"su\ufffdx", "suffix"},
	// ff
	{"coe\ufffdect", "coeffect"},
	{"e\ufffdect", "effect"},
	{"e\ufffdekt", "effekt"},
	{"e\ufffdort", "effort"},
	{"a\ufffdect", "affect"},
	{"a\ufffdord", "afford"},
	{"di\ufffder", "differ"},
	{"o\ufffder", "offer"},
	{"bu\ufffder", "buffer"},
	{"gi\ufffdord", "gifford"},
	// fl
	{"con\ufffduent", "confluent"},
	{"con\ufffdict", "conflict"},
	{"con\ufffdct", "conflict"},
	{"re\ufffdect", "reflect"},
	{"in\ufffduen", "influen"},
	{"work\ufffdow", "workflow"},
	{"over\ufffdow", "overflow"},
	{"data\ufffdow", "dataflow"},
	{"ep\ufffd", "epfl"},
	// fi (stem/substring matches)
	{"con\ufffdg", "config"},
	{"con\ufffdn", "confin"},
	{"con\ufffdrm", "confirm"},
	{"speci\ufffdc", "specific"},
	{"signi\ufffdc", "signific"},
	{"noti\ufffd", "notifi"},
	{"identi\ufffd", "identifi"},
	{"modi\ufffd", "modifi"},
	{"veri\ufffd", "verifi"},
	{"classi\ufffd", "classifi"},
	{"simpli\ufffd", "simplifi"},
	{"quanti\ufffd", "quantifi"},
	{"satis\ufffd", "satisfi"},
	{"certi\ufffd", "certifi"},
	{"uni\ufffd", "unifi"},
	{"de\ufffdn", "defin"},
	{"bene\ufffdt", "benefit"},
	{"bene\ufffdc", "benefic"},
	{"pro\ufffdle", "profile"},
	{"pre\ufffdx", "prefix"},
	{"in\ufffdnite", "infinite"},
}

// Exact whole-word rules (lowercase) for short fi/fl/ff words where substring
// replacement could otherwise affect unrelated tokens.
var pdfFFFDExactWords = map[string]string{
	"\ufffdber":  "fiber",
	"\ufffdbers": "fibers",
	"\ufffdle":   "file",
	"\ufffdles":  "files",
	"\ufffdeld":  "field",
	"\ufffdelds": "fields",
	"\ufffdnd":   "find",
	"\ufffdnds":  "finds",
	"\ufffdrst":  "first",
	"\ufffdnal":  "final",
	"\ufffdnally": "finally",
	"\ufffdgure": "figure",
	"\ufffdgures": "figures",
	"\ufffdxed":  "fixed",
	"\ufffdxes":  "fixes",
	"\ufffdx":    "fix",
	"\ufffdxity": "fixity",
	"\ufffdow":   "flow",
	"\ufffdows":  "flows",
	"\ufffdag":   "flag",
	"\ufffdags":  "flags",
	"\ufffdat":   "flat",
	"\ufffdlter": "filter",
	"\ufffdlters": "filters",
	"\ufffdnite": "finite",
	"\ufffdt":    "fit",
	"\ufffdts":   "fits",
	"\ufffdne":   "fine",
	"\ufffdner":  "finer",
	"\ufffdve":   "five",
	"\ufffdfth":  "fifth",
	"\ufffdre":   "fire",
	"\ufffdight": "flight",
	"\ufffdrm":   "firm",
}

func isASCIIUpper(b byte) bool { return b >= 'A' && b <= 'Z' }
func isASCIILetter(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func applyTokenCase(orig, repaired string) string {
	letters := 0
	uppers := 0
	for i := 0; i < len(orig); i++ {
		if isASCIILetter(orig[i]) {
			letters++
			if isASCIIUpper(orig[i]) {
				uppers++
			}
		}
	}
	if letters >= 2 && uppers == letters {
		return strings.ToUpper(repaired)
	}
	if len(orig) > 0 && isASCIIUpper(orig[0]) && len(repaired) > 0 && repaired[0] >= 'a' && repaired[0] <= 'z' {
		return strings.ToUpper(repaired[:1]) + repaired[1:]
	}
	return repaired
}

func repairFFFDToken(tok string) string {
	if tok == "\ufffd" {
		return tok
	}
	low := strings.ToLower(tok)
	if exact, ok := pdfFFFDExactWords[low]; ok {
		return applyTokenCase(tok, exact)
	}
	repaired := low
	for _, r := range pdfFFFDRules {
		if strings.Contains(repaired, r.needle) {
			repaired = strings.ReplaceAll(repaired, r.needle, r.repl)
		}
	}
	if repaired == low {
		return tok
	}
	return applyTokenCase(tok, repaired)
}

func normalizePDFExtractedText(s string) string {
	if s == "" {
		return s
	}
	s = pdfLigatureReplacer.Replace(s)
	if !strings.ContainsRune(s, '\ufffd') {
		return s
	}
	return pdfFFFDTokenRe.ReplaceAllStringFunc(s, repairFFFDToken)
}

func countNonWhitespace(s string) int {
	n := 0
	for _, r := range s {
		if r != ' ' && r != '\t' && r != '\n' && r != '\r' && r != '\f' {
			n++
		}
	}
	return n
}

func countEmbeddedPDFImages(raw []byte) int {
	return len(pdfImgObjRe.FindAllIndex(raw, -1))
}

func extractPDFPagesSafe(path string, maxPages int) (res PDFExtractResult, err error) {
	defer func() {
		if rec := recover(); rec != nil {
			err = fmt.Errorf("PDF parse error: %v", rec)
		}
	}()
	st, serr := os.Stat(path)
	if serr != nil {
		return res, serr
	}
	if st.Size() > maxPDFReadBytes {
		return res, fmt.Errorf("PDF exceeds %d MiB read limit", maxPDFReadBytes>>20)
	}
	raw, rerr := readPrefixBytes(path, maxPDFReadBytes)
	if rerr != nil {
		return res, rerr
	}
	if !bytes.HasPrefix(raw, []byte("%PDF-")) {
		return res, fmt.Errorf("invalid PDF header")
	}
	res.EmbeddedImages = countEmbeddedPDFImages(raw)

	doc, oerr := gxpdf.Open(path)
	if oerr != nil {
		return res, oerr
	}
	defer func() { _ = doc.Close() }()

	totalPages := doc.PageCount()
	if totalPages <= 0 {
		totalPages = 1
	}
	res.PageCount = uint32(totalPages)

	limitPages := totalPages
	if maxPages > 0 && maxPages < limitPages {
		limitPages = maxPages
	}
	res.Pages = make([]PDFPage, 0, limitPages)
	totalBytes := 0
	nonWS := 0
	for i := 1; i <= limitPages; i++ {
		txt, perr := doc.ExtractTextFromPage(i)
		if perr != nil {
			txt = ""
		}
		txt = strings.TrimSpace(normalizePDFExtractedText(txt))
		if totalBytes+len(txt) > maxPDFOutputBytes {
			rem := maxPDFOutputBytes - totalBytes
			if rem > 0 {
				txt = txt[:rem]
				for len(txt) > 0 && !utf8.ValidString(txt) {
					txt = txt[:len(txt)-1]
				}
			} else {
				txt = ""
			}
		}
		totalBytes += len(txt)
		nonWS += countNonWhitespace(txt)
		res.Pages = append(res.Pages, PDFPage{Number: i, Text: txt})
	}
	// Only classify as true scanned PDF when text layer is virtually absent AND image XObjects exist.
	if nonWS < 20*int(res.PageCount) && nonWS < 80 && res.EmbeddedImages > 0 {
		res.IsScanned = true
		res.HasTextLayer = false
	} else if nonWS > 0 {
		res.HasTextLayer = true
	}
	return res, nil
}

// ExtractPDFPages extracts structured per-page UTF-8 text from compressed
// FlateDecode streams and Type0/ToUnicode CMaps using pure Go github.com/coregx/gxpdf.
func ExtractPDFPages(path string) (PDFExtractResult, error) {
	return extractPDFPagesSafe(path, 0)
}

// ExtractPDFText returns page texts joined with '\f' so Web preview splits pages accurately.
func ExtractPDFText(path string) (string, uint32, error) {
	res, err := ExtractPDFPages(path)
	if err != nil {
		return "", 0, err
	}
	parts := make([]string, len(res.Pages))
	for i, pg := range res.Pages {
		parts[i] = pg.Text
	}
	return strings.Join(parts, "\f"), res.PageCount, nil
}

// ExtractPDFImages extracts up to maxImages (<= 4) embedded JPEG image streams (<= 4 MiB each)
// for multimodal vision fallback on true scanned/image-only PDFs.
func ExtractPDFImages(path string, maxImages int) ([]ExtractedImage, error) {
	if maxImages <= 0 || maxImages > maxPDFImagesCap {
		maxImages = maxPDFImagesCap
	}
	raw, err := readPrefixBytes(path, maxPDFReadBytes)
	if err != nil {
		return nil, err
	}
	if !bytes.HasPrefix(raw, []byte("%PDF-")) {
		return nil, fmt.Errorf("invalid PDF header")
	}
	var out []ExtractedImage
	pos := 0
	for len(out) < maxImages && pos < len(raw) {
		rel := bytes.Index(raw[pos:], []byte("obj"))
		if rel < 0 {
			break
		}
		objStart := pos + rel
		endObjRel := bytes.Index(raw[objStart:], []byte("endobj"))
		if endObjRel < 0 {
			break
		}
		objBytes := raw[objStart : objStart+endObjRel]
		pos = objStart + endObjRel + len("endobj")

		if !pdfImgObjRe.Match(objBytes) || !pdfDCTFilterRe.Match(objBytes) {
			continue
		}
		stIdx := bytes.Index(objBytes, pdfStreamTag)
		if stIdx < 0 {
			continue
		}
		dataStart := stIdx + len(pdfStreamTag)
		if dataStart < len(objBytes) && objBytes[dataStart] == '\r' {
			dataStart++
		}
		if dataStart < len(objBytes) && objBytes[dataStart] == '\n' {
			dataStart++
		}
		endIdx := bytes.LastIndex(objBytes[dataStart:], pdfEndStream)
		if endIdx <= 0 {
			continue
		}
		img := bytes.TrimRight(objBytes[dataStart:dataStart+endIdx], "\r\n")
		if len(img) < 4 || len(img) > maxPDFImageBytes {
			continue
		}
		// JPEG SOI marker check (0xFF 0xD8 0xFF)
		if img[0] == 0xFF && img[1] == 0xD8 && img[2] == 0xFF {
			cp := make([]byte, len(img))
			copy(cp, img)
			out = append(out, ExtractedImage{MimeType: "image/jpeg", Data: cp})
		}
	}
	return out, nil
}

// ReadPDFPageRange returns a bounded page window (0-based offset, limit 1..15, default 5)
// formatted as "=== Page X / N ===" and capped at 14,000 runes.
func ReadPDFPageRange(path string, offset, limit int) (string, error) {
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 || limit > 15 {
		limit = 5
	}
	res, err := ExtractPDFPages(path)
	if err != nil {
		return "", err
	}
	if res.IsScanned {
		return fmt.Sprintf("检测到扫描/图片型 PDF（共 %d 页，内嵌 %d 张图片，未检测到可提取文字层）。如当前模型支持视觉能力，图片已自动附加；也可提醒用户切换支持视觉的模型。", res.PageCount, res.EmbeddedImages), nil
	}
	total := len(res.Pages)
	if offset >= total {
		return fmt.Sprintf("已到达 PDF 末尾（共 %d 页，offset=%d）。", res.PageCount, offset), nil
	}
	end := min(total, offset+limit)
	var sb strings.Builder
	const maxOut = 14000
	shown := 0
	for i := offset; i < end; i++ {
		block := fmt.Sprintf("=== Page %d / %d ===\n%s\n\n", res.Pages[i].Number, res.PageCount, strings.TrimSpace(res.Pages[i].Text))
		if shown > 0 && utf8.RuneCountInString(sb.String())+utf8.RuneCountInString(block) > maxOut {
			break
		}
		sb.WriteString(block)
		shown++
	}
	out := strings.TrimSpace(sb.String())
	r := []rune(out)
	if len(r) > maxOut {
		out = string(r[:maxOut]) + "\n... [单次输出已截断，请缩小 limit 或使用 query 检索]"
	}
	nextOff := offset + shown
	if nextOff < total {
		out += fmt.Sprintf("\n\n（已显示第 %d-%d 页，共 %d 页；继续翻页请传 offset=%d, limit=%d，或传 query=... 全文检索。）", offset+1, nextOff, res.PageCount, nextOff, limit)
	} else {
		out += fmt.Sprintf("\n\n（已显示第 %d-%d 页，共 %d 页，已到末尾。）", offset+1, nextOff, res.PageCount)
	}
	return out, nil
}

// SearchPDF searches ALL pages of a PDF and reports every hit with [Page N] context.
func SearchPDF(path, query string, maxOutRunes int) (string, error) {
	if maxOutRunes <= 0 {
		maxOutRunes = 8000
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return "", fmt.Errorf("query must not be empty")
	}
	res, err := ExtractPDFPages(path)
	if err != nil {
		return "", err
	}
	if res.IsScanned {
		return fmt.Sprintf("检测到扫描/图片型 PDF（共 %d 页，内嵌 %d 张图片），无文字层可供关键词检索。", res.PageCount, res.EmbeddedImages), nil
	}
	var sb strings.Builder
	hits := 0
	runesUsed := 0
	for _, pg := range res.Pages {
		lines := strings.Split(pg.Text, "\n")
		for li, ln := range lines {
			if strings.Contains(strings.ToLower(ln), q) {
				hits++
				var snip strings.Builder
				if li > 0 && strings.TrimSpace(lines[li-1]) != "" && hits <= 10 {
					snip.WriteString(clipRunes(lines[li-1], 120))
					snip.WriteString(" / ")
				}
				snip.WriteString(clipRunes(ln, 260))
				if li+1 < len(lines) && strings.TrimSpace(lines[li+1]) != "" && hits <= 10 {
					snip.WriteString(" / ")
					snip.WriteString(clipRunes(lines[li+1], 120))
				}
				entry := fmt.Sprintf("[Page %d] %s\n", pg.Number, snip.String())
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
		return fmt.Sprintf("未找到包含 %q 的内容（共扫描全部 %d 页）。", query, res.PageCount), nil
	}
	out := strings.TrimSpace(sb.String())
	if r := []rune(out); len(r) > maxOutRunes {
		out = string(r[:maxOutRunes]) + "\n... [命中结果已截断]"
	}
	return fmt.Sprintf("共命中 %d 处（共扫描全部 %d 页）：\n%s", hits, res.PageCount, out), nil
}
