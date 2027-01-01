package docs

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/wuonhai/oka/internal/protocol"
)

func TestOfficeDocsRoundtrip(t *testing.T) {
	dir := t.TempDir()

	// XLSX
	xp := filepath.Join(dir, "budget.xlsx")
	if err := WriteSimpleXLSX(xp, "财务", []string{"部门", "预算"}, [][]string{{"研发", "12000"}, {"汇总", "=SUM(B2:B2)"}}); err != nil {
		t.Fatal(err)
	}
	p := PreviewFile("art_x", xp, "budget.xlsx", protocol.PreviewSheetTable, 0, 0, 10)
	if p.Sheet == nil || p.Sheet.TotalRows != 2 || p.Sheet.Headers[0] != "部门" || p.Sheet.Rows[1][1] != "=SUM(B2:B2)" {
		t.Fatalf("unexpected xlsx preview: %+v", p.Sheet)
	}
	if len(p.Sheets) != 1 || p.Sheets[0].Name != "财务" || len(p.Sheets[0].Rows) != 2 {
		t.Fatalf("expected Sheets[] populated for frontend, got %+v", p.Sheets)
	}

	// DOCX (stored without extension, like uploads/up_xxx)
	dp := filepath.Join(dir, "up_docx123")
	if err := WriteSimpleDOCX(dp, "年度总结", "第一行内容\n第二行内容"); err != nil {
		t.Fatal(err)
	}
	txt, err := ExtractDOCXText(dp)
	if err != nil || !strings.Contains(txt, "年度总结") || !strings.Contains(txt, "第二行内容") {
		t.Fatalf("unexpected docx text: %q err=%v", txt, err)
	}
	dpv := PreviewFile("art_d", dp, "report.docx", protocol.PreviewText, 0, 0, 10)
	if dpv.Mode != protocol.PreviewText || dpv.Title != "report.docx" || dpv.Text == nil || strings.HasPrefix(*dpv.Text, "PK") || !strings.Contains(*dpv.Text, "年度总结") {
		t.Fatalf("extensionless docx preview failed: %+v", dpv)
	}
	dLLM, err := ExtractFileForLLM(dp, "report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 5000)
	if err != nil || !strings.Contains(dLLM, "第二行内容") {
		t.Fatalf("ExtractFileForLLM docx failed: %q err=%v", dLLM, err)
	}

	// CSV (extensionless upload)
	cp := filepath.Join(dir, "up_csv123")
	if err := WriteCSV(cp, []string{"SKU", "Qty"}, [][]string{{"A1", "10"}, {"B2", "20"}}); err != nil {
		t.Fatal(err)
	}
	cpv := PreviewFile("art_c", cp, "orders.csv", protocol.PreviewSheetTable, 0, 0, 10)
	if cpv.Title != "orders.csv" || len(cpv.Sheets) != 1 || cpv.Sheets[0].Headers[0] != "SKU" {
		t.Fatalf("extensionless csv preview failed: %+v", cpv)
	}
	cLLM, err := ExtractFileForLLM(cp, "orders.csv", "text/csv", 5000)
	if err != nil || !strings.Contains(cLLM, "| SKU | Qty |") || !strings.Contains(cLLM, "| B2 | 20 |") {
		t.Fatalf("ExtractFileForLLM csv failed: %q err=%v", cLLM, err)
	}

	// MD (extensionless upload)
	mp := filepath.Join(dir, "up_md123")
	_ = os.WriteFile(mp, []byte("# 标题\n正文内容"), 0o644)
	mpv := PreviewFile("art_m", mp, "notes.md", protocol.PreviewMarkdown, 0, 0, 10)
	if mpv.Markdown == nil || !strings.Contains(*mpv.Markdown, "# 标题") {
		t.Fatalf("expected Markdown populated, got %+v", mpv)
	}
	mLLM, err := ExtractFileForLLM(mp, "notes.md", "text/markdown", 5000)
	if err != nil || !strings.Contains(mLLM, "正文内容") {
		t.Fatalf("ExtractFileForLLM md failed: %q err=%v", mLLM, err)
	}

	// PDF
	pp := filepath.Join(dir, "memo.pdf")
	if err := WriteSimplePDF(pp, "Quarterly Memo", []string{"Revenue up 20%"}); err != nil {
		t.Fatal(err)
	}
	ptxt, pages, err := ExtractPDFText(pp)
	if err != nil || pages != 1 || !strings.Contains(ptxt, "Revenue up 20%") {
		t.Fatalf("unexpected pdf: pages=%d text=%q err=%v", pages, ptxt, err)
	}
	ppv := PreviewFile("art_p", pp, "memo.pdf", protocol.PreviewPdfPages, 0, 0, 10)
	if len(ppv.Pages) != 1 || !strings.Contains(ppv.Pages[0].Text, "Revenue up 20%") {
		t.Fatalf("expected Pages[] populated for PDF preview, got %+v", ppv.Pages)
	}

	// Corrupt file falls back to download_only
	bp := filepath.Join(dir, "bad.xlsx")
	_ = os.WriteFile(bp, []byte("not a zip"), 0o644)
	bpv := PreviewFile("art_bad", bp, "bad.xlsx", protocol.PreviewSheetTable, 0, 0, 10)
	if bpv.Mode != protocol.PreviewDownloadOnly {
		t.Fatalf("expected download_only fallback, got %s", bpv.Mode)
	}

	// 64 MiB limit
	if MaxUploadBytes != 64*1024*1024 {
		t.Fatalf("expected 64 MiB MaxUploadBytes, got %d", MaxUploadBytes)
	}

	// CSV UTF-8 BOM check
	csvRaw, _ := os.ReadFile(cp)
	if !bytes.HasPrefix(csvRaw, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatalf("expected UTF-8 BOM prefix on CSV, got %v", csvRaw[:min(4, len(csvRaw))])
	}

	// DOCX heading XML check (# heading stripped and styled bold)
	hp := filepath.Join(dir, "headed.docx")
	if err := WriteSimpleDOCX(hp, "主标题", "# 一级标题\n## 二级标题\n普通段落"); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.OpenReader(hp)
	if err != nil {
		t.Fatal(err)
	}
	var docXML string
	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			rc, _ := f.Open()
			b, _ := io.ReadAll(rc)
			_ = rc.Close()
			docXML = string(b)
		}
	}
	_ = zr.Close()
	if !strings.Contains(docXML, "<w:b/>") || strings.Contains(docXML, "# 一级标题") || !strings.Contains(docXML, "一级标题") {
		t.Fatalf("expected bold heading without raw '#', got %s", docXML)
	}

	// Bounded InspectUploadSummary + streaming SearchFileStream + ReadTextLineRange
	lp := filepath.Join(dir, "big.log")
	var big strings.Builder
	for i := 1; i <= 3000; i++ {
		if i == 2500 {
			big.WriteString("NEEDLE_EVENT order_id=987654 status=paid\n")
		} else {
			big.WriteString("normal info log line padding payload 0123456789abcdef\n")
		}
	}
	_ = os.WriteFile(lp, []byte(big.String()), 0o644)
	sum := InspectUploadSummary(lp, "big.log", "text/plain")
	if len([]rune(sum)) > 360 || !strings.Contains(sum, "约") {
		t.Fatalf("unexpected bounded summary: %q", sum)
	}
	hits, err := SearchFileStream(lp, "big.log", "text/plain", "NEEDLE_EVENT", 4000)
	if err != nil || !strings.Contains(hits, "L2500") || !strings.Contains(hits, "987654") {
		t.Fatalf("streaming search failed: %q err=%v", hits, err)
	}
	paged, err := ReadTextLineRange(lp, 2499, 2)
	if err != nil || !strings.Contains(paged, "2500: NEEDLE_EVENT") {
		t.Fatalf("line pagination failed: %q err=%v", paged, err)
	}
}

func zlibCompress(t *testing.T, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zlib.NewWriter(&buf)
	_, _ = zw.Write(data)
	_ = zw.Close()
	return buf.Bytes()
}

func buildRawPDF(objs [][]byte) []byte {
	var out bytes.Buffer
	out.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objs))
	for i, o := range objs {
		offsets[i] = out.Len()
		fmt.Fprintf(&out, "%d 0 obj\n", i+1)
		out.Write(o)
		out.WriteString("\nendobj\n")
	}
	xref := out.Len()
	fmt.Fprintf(&out, "xref\n0 %d\n0000000000 65535 f \n", len(objs)+1)
	for _, off := range offsets {
		fmt.Fprintf(&out, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&out, "trailer << /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objs)+1, xref)
	return out.Bytes()
}

func TestPDFExtractFlateDecodeAndToUnicodeCMap(t *testing.T) {
	dir := t.TempDir()
	cmap := `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
7 beginbfchar
<0001> <0041>
<0002> <0062>
<0003> <0073>
<0004> <0074>
<0005> <0072>
<0006> <0063>
<0007> <0061>
endbfchar
endcmap
end
end`
	p1Stream := zlibCompress(t, []byte("BT /F0 12 Tf 50 750 Td <00010002000300040005000700060004> Tj /F1 12 Tf 0 -20 Td (Introduction paragraph explaining the model architecture cleanly.) Tj ET"))
	p2Stream := zlibCompress(t, []byte("BT /F1 12 Tf 50 750 Td (Koishi theorem verification on page two with details.) Tj ET"))
	cmapStream := zlibCompress(t, []byte(cmap))

	makeStreamObj := func(dict string, data []byte) []byte {
		var b bytes.Buffer
		fmt.Fprintf(&b, "<< %s /Length %d >>\nstream\n", dict, len(data))
		b.Write(data)
		b.WriteString("\nendstream")
		return b.Bytes()
	}

	objs := [][]byte{
		[]byte(`<< /Type /Catalog /Pages 2 0 R >>`),
		[]byte(`<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>`),
		[]byte(`<< /Type /Page /Parent 2 0 R /Resources << /Font << /F0 6 0 R /F1 5 0 R >> >> /MediaBox [0 0 612 792] /Contents 7 0 R >>`),
		[]byte(`<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0 0 612 792] /Contents 8 0 R >>`),
		[]byte(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`),
		[]byte(`<< /Type /Font /Subtype /Type0 /BaseFont /SyntheticCID /Encoding /Identity-H /DescendantFonts [9 0 R] /ToUnicode 10 0 R >>`),
		makeStreamObj(`/Filter /FlateDecode`, p1Stream),
		makeStreamObj(`/Filter /FlateDecode`, p2Stream),
		[]byte(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /SyntheticCID /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>`),
		makeStreamObj(`/Filter /FlateDecode`, cmapStream),
	}
	pdfPath := filepath.Join(dir, "paper_synth.pdf")
	if err := os.WriteFile(pdfPath, buildRawPDF(objs), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := ExtractPDFPages(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	if res.PageCount != 2 || !res.HasTextLayer || res.IsScanned {
		t.Fatalf("unexpected PDF metadata: %+v", res)
	}
	if !strings.Contains(res.Pages[0].Text, "Abstract") || !strings.Contains(res.Pages[0].Text, "Introduction") {
		t.Fatalf("page 1 FlateDecode+ToUnicode extraction failed: %q", res.Pages[0].Text)
	}
	if !strings.Contains(res.Pages[1].Text, "Koishi theorem") {
		t.Fatalf("page 2 FlateDecode extraction failed: %q", res.Pages[1].Text)
	}
	joined, pages, err := ExtractPDFText(pdfPath)
	if err != nil || pages != 2 || !strings.Contains(joined, "\f") {
		t.Fatalf("expected \\f separated pages, got pages=%d err=%v text=%q", pages, err, joined)
	}
	paged, err := ReadPDFPageRange(pdfPath, 1, 1)
	if err != nil || !strings.Contains(paged, "=== Page 2 / 2 ===") || !strings.Contains(paged, "Koishi") {
		t.Fatalf("ReadPDFPageRange failed: %q err=%v", paged, err)
	}
	hits, err := SearchPDF(pdfPath, "Koishi", 4000)
	if err != nil || !strings.Contains(hits, "[Page 2]") || !strings.Contains(hits, "共扫描全部 2 页") {
		t.Fatalf("SearchPDF failed: %q err=%v", hits, err)
	}
}

func TestPDFScannedDetectionAndImageExtraction(t *testing.T) {
	dir := t.TempDir()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			img.Set(x, y, color.RGBA{R: 200, G: 100, B: 50, A: 255})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	jpgBytes := jpgBuf.Bytes()

	var imgObj bytes.Buffer
	fmt.Fprintf(&imgObj, "<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n", len(jpgBytes))
	imgObj.Write(jpgBytes)
	imgObj.WriteString("\nendstream")

	objs := [][]byte{
		[]byte(`<< /Type /Catalog /Pages 2 0 R >>`),
		[]byte(`<< /Type /Pages /Kids [3 0 R] /Count 1 >>`),
		[]byte(`<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >>`),
		imgObj.Bytes(),
		[]byte("<< /Length 22 >>\nstream\nq 200 0 0 200 50 500 cm /Im1 Do Q\nendstream"),
	}
	pdfPath := filepath.Join(dir, "scanned.pdf")
	if err := os.WriteFile(pdfPath, buildRawPDF(objs), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := ExtractPDFPages(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	if !res.IsScanned || res.HasTextLayer || res.EmbeddedImages != 1 {
		t.Fatalf("expected scanned PDF with 1 embedded image, got %+v", res)
	}
	imgs, err := ExtractPDFImages(pdfPath, 4)
	if err != nil || len(imgs) != 1 || imgs[0].MimeType != "image/jpeg" || !bytes.Equal(imgs[0].Data, jpgBytes) {
		t.Fatalf("ExtractPDFImages mismatch: len=%d err=%v", len(imgs), err)
	}
}

func TestXLSXSearchScansBeyond200Rows(t *testing.T) {
	dir := t.TempDir()
	xp := filepath.Join(dir, "large.xlsx")
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(content))
	}
	add("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`)
	add("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="SheetAlpha" sheetId="1" r:id="rId1"/><sheet name="SheetBeta" sheetId="2" r:id="rId2"/></sheets></workbook>`)
	add("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`)

	makeSheet := func(rows int, needleRow int) string {
		var sb strings.Builder
		sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`)
		for r := 1; r <= rows; r++ {
			val := fmt.Sprintf("item-%d", r)
			if r == needleRow {
				val = "NEEDLE_ROW_950"
			}
			fmt.Fprintf(&sb, `<row r="%d"><c r="A%d" t="inlineStr"><is><t>%s</t></is></c></row>`, r, r, val)
		}
		sb.WriteString(`</sheetData></worksheet>`)
		return sb.String()
	}
	add("xl/worksheets/sheet1.xml", makeSheet(250, -1))
	add("xl/worksheets/sheet2.xml", makeSheet(950, 950))
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(xp, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}

	hits, err := SearchXLSX(xp, "NEEDLE_ROW_950", 4000)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(hits, "[Sheet: SheetBeta | Row 950]") || !strings.Contains(hits, "2 个工作表、1200 行") {
		t.Fatalf("SearchXLSX failed to scan all 1200 rows: %q", hits)
	}
	sum, err := InspectXLSXSummary(xp)
	if err != nil || !strings.Contains(sum, "SheetAlpha (250行)") || !strings.Contains(sum, "SheetBeta (950行)") {
		t.Fatalf("InspectXLSXSummary mismatch: %q err=%v", sum, err)
	}
}

func TestDOCXTablesHeadersAndPagination(t *testing.T) {
	dir := t.TempDir()
	dp := filepath.Join(dir, "rich.docx")
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(content))
	}
	add("word/header1.xml", `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>机密页眉</w:t></w:r></w:p></w:hdr>`)
	add("word/footer1.xml", `<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>页脚声明</w:t></w:r></w:p></w:ftr>`)
	add("word/footnotes.xml", `<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote><w:p><w:r><w:t>注释内容一</w:t></w:r></w:p></w:footnote></w:footnotes>`)
	add("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`+
		`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>总览章节</w:t></w:r></w:p>`+
		`<w:p><w:r><w:t>第一列</w:t><w:tab/><w:t>第二列</w:t><w:br/><w:t>换行内容</w:t></w:r></w:p>`+
		`<w:tbl><w:tr><w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr>`+
		`<w:tr><w:tc><w:p><w:r><w:t>营收</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>500万</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`+
		`</w:body></w:document>`)
	_ = zw.Close()
	if err := os.WriteFile(dp, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	txt, err := ExtractDOCXText(dp)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"机密页眉", "# 总览章节", "第一列\t第二列\n换行内容", "| 指标 | 金额 |\n| --- | --- |\n| 营收 | 500万 |", "注释内容一", "页脚声明"} {
		if !strings.Contains(txt, want) {
			t.Fatalf("ExtractDOCXText missing %q in:\n%s", want, txt)
		}
	}
	paged, err := ReadDOCXLineRange(dp, 2, 3)
	if err != nil || !strings.Contains(paged, "3: ") {
		t.Fatalf("ReadDOCXLineRange failed: %q err=%v", paged, err)
	}
}

func TestPPTXSlideExtractionOrderAndSearch(t *testing.T) {
	dir := t.TempDir()
	pp := filepath.Join(dir, "deck.pptx")
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(content))
	}
	// Insert slides in deliberately shuffled order so lexicographic sort would place slide10 before slide2!
	order := []int{10, 1, 12, 2, 11, 3, 4, 5, 6, 7, 8, 9}
	for _, n := range order {
		add(fmt.Sprintf("ppt/slides/slide%d.xml", n),
			fmt.Sprintf(`<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>SlideBody-%d</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`, n))
	}
	add("ppt/notesSlides/notesSlide11.xml", `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>KeynoteReminderToken</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`)
	_ = zw.Close()
	if err := os.WriteFile(pp, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}

	slides, err := ExtractPPTXSlides(pp)
	if err != nil {
		t.Fatal(err)
	}
	if len(slides) != 12 {
		t.Fatalf("expected 12 slides, got %d", len(slides))
	}
	if slides[1].Number != 2 || slides[9].Number != 10 {
		t.Fatalf("slides not in natural numeric order: [1]=%d [9]=%d", slides[1].Number, slides[9].Number)
	}
	if !strings.Contains(slides[10].Notes, "KeynoteReminderToken") {
		t.Fatalf("expected slide 11 speaker notes, got %+v", slides[10])
	}
	paged, err := ReadPPTXSlideRange(pp, 9, 3)
	if err != nil || !strings.Contains(paged, "=== Slide 10 / 12 ===") || !strings.Contains(paged, "=== Slide 12 / 12 ===") {
		t.Fatalf("ReadPPTXSlideRange failed: %q err=%v", paged, err)
	}
	hits, err := SearchPPTX(pp, "KeynoteReminderToken", 4000)
	if err != nil || !strings.Contains(hits, "[Slide 11]") || !strings.Contains(hits, "全部 12 页幻灯片") {
		t.Fatalf("SearchPPTX failed: %q err=%v", hits, err)
	}
}

func TestNormalizePDFExtractedText(t *testing.T) {
	// Presentation ligatures + NBSP
	pres := "e\uFB00ect \uFB01le \uFB02ow o\uFB03ce o\uFB04ine \uFB01\u00A0\uFB05\uFB06"
	gotPres := normalizePDFExtractedText(pres)
	wantPres := "effect file flow office offline fi stst"
	if gotPres != wantPres {
		t.Fatalf("presentation ligatures mismatch:\ngot:  %q\nwant: %q", gotPres, wantPres)
	}

	// LaTeX U+FFFD ligatures + case preservation + punctuation + non-ASCII/Chinese/math preserved
	in := "The e\ufffdect and coe\ufffdect, CoE\ufffdects, E\ufffdECT, noti\ufffdes speci\ufffdcation. con\ufffdguration De\ufffdnition 12, \ufffdber.apply, o\ufffdine, o\ufffdline, e\ufffdcient, su\ufffdcient, 中文内容与数学符号(\ufffd𝑘,⊕𝑘)."
	got := normalizePDFExtractedText(in)
	for _, want := range []string{
		"The effect and coeffect,",
		"Coeffects,",
		"EFFECT,",
		"notifies specification.",
		"configuration",
		"Definition 12,",
		"fiber.apply,",
		"offline, offline,",
		"efficient, sufficient,",
		"中文内容与数学符号(\ufffd𝑘,⊕𝑘).",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("normalizePDFExtractedText missing %q in:\n%s", want, got)
		}
	}
	// Normal ASCII words without U+FFFD must not be altered.
	clean := "The effect file config definition first final reflect conflict."
	if gotClean := normalizePDFExtractedText(clean); gotClean != clean {
		t.Fatalf("clean text mutated: got=%q want=%q", gotClean, clean)
	}
}
