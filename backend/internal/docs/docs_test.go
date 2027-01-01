package docs

import (
	"archive/zip"
	"bytes"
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
