package docs

import (
	"archive/zip"
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/wuonhai/oka/internal/protocol"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func TestWordPublicationAndBinaryText(t *testing.T) {
	path := filepath.Join(t.TempDir(), "report.docx")
	if err := WriteDOCXReport(path, "季度", "## 成本比较", []string{"渠道", "成本"}, [][]string{{"搜索", "12 元"}}); err != nil {
		t.Fatal(err)
	}
	text, err := ExtractDOCXText(path)
	if err != nil || !strings.Contains(text, "## 成本比较") || !strings.Contains(text, "| 搜索 | 12 元 |") {
		t.Fatal(text, err)
	}
	// A Word piece table containing an ANSI span followed by UTF-16LE.
	doc := []byte{'A', 'B', 0x2d, 0x4e, 0x87, 0x65}
	clx := make([]byte, 5+28)
	clx[0] = 2
	binary.LittleEndian.PutUint32(clx[1:], 28)
	binary.LittleEndian.PutUint32(clx[9:], 2)
	binary.LittleEndian.PutUint32(clx[13:], 4)
	binary.LittleEndian.PutUint32(clx[19:], 0x40000000)
	binary.LittleEndian.PutUint32(clx[27:], 2)
	if got, err := wordPieces(doc, clx, 4); err != nil || got != "AB中文" {
		t.Fatalf("%q %v", got, err)
	}
	if _, err := wordPieces(doc[:3], clx, 4); err == nil {
		t.Fatal("accepted invalid span")
	}
}

func TestPreviewCurrentSheetContract(t *testing.T) {
	path := filepath.Join(t.TempDir(), "book.xlsx")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	z := zip.NewWriter(f)
	parts := map[string]string{
		"xl/workbook.xml":          `<workbook><sheets><sheet name="说明"/><sheet name="明细"/><sheet name="空表"/></sheets></workbook>`,
		"xl/worksheets/sheet1.xml": `<worksheet><sheetData><row><c t="inlineStr"><is><t>说明</t></is></c></row></sheetData></worksheet>`,
		"xl/worksheets/sheet2.xml": `<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>渠道</t></is></c><c r="B1" t="inlineStr"><is><t>成本</t></is></c></row><row><c r="A2" t="inlineStr"><is><t>搜索</t></is></c><c r="B2"><f>120/10</f><v>12</v></c></row><row><c r="B3"><f>100/5</f></c></row></sheetData></worksheet>`,
		"xl/worksheets/sheet3.xml": `<worksheet><sheetData/></worksheet>`,
	}
	for k, v := range parts {
		w, e := z.Create(k)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = fmt.Fprint(w, v); e != nil {
			t.Fatal(e)
		}
	}
	if err = z.Close(); err != nil {
		t.Fatal(err)
	}
	if err = f.Close(); err != nil {
		t.Fatal(err)
	}
	pv := PreviewFile("a", path, "book.xlsx", protocol.PreviewSheetTable, 1, 0, 1)
	if pv.Sheet == nil || pv.Sheet.SheetIndex != 1 || pv.Sheet.TotalRows != 2 || len(pv.Sheets) != 1 || pv.Sheets[0].Name != "明细" || pv.Sheet.Rows[0][1] != "12" {
		t.Fatalf("%+v", pv)
	}
	next := PreviewFile("a", path, "book.xlsx", protocol.PreviewSheetTable, 1, 1, 1)
	if next.Sheet.Rows[0][0] != "" || next.Sheet.Rows[0][1] != "=100/5" {
		t.Fatal(next.Sheet)
	}
	empty := PreviewFile("a", path, "book.xlsx", protocol.PreviewSheetTable, 2, 0, 50)
	if empty.Sheet.Rows == nil || empty.Sheet.Headers == nil {
		t.Fatal("empty sheet serialized as null")
	}
}

func TestOfficeCSVEncodingsAndPageBoundaries(t *testing.T) {
	for _, sample := range []string{"渠道,说明\n搜索,\"中文,行\"\n社区,二\n", "渠道\t说明\n搜索\t中文\n社区\t二\n"} {
		name := "table.csv"
		if strings.Contains(sample, "\t") {
			name = "table.tsv"
		}
		gb, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(sample))
		if err != nil {
			t.Fatal(err)
		}
		for _, b := range [][]byte{gb, []byte("\ufeff" + sample)} {
			path := filepath.Join(t.TempDir(), name)
			if err := os.WriteFile(path, b, 0600); err != nil {
				t.Fatal(err)
			}
			pv := PreviewFile("a", path, name, protocol.PreviewSheetTable, 0, 0, 1)
			if pv.Sheet == nil || !pv.Sheet.HasMore || pv.Sheet.Rows[0][0] != "搜索" {
				t.Fatal(pv.Sheet)
			}
			next := PreviewFile("a", path, name, protocol.PreviewSheetTable, 0, 1, 1)
			if next.Sheet.HasMore || next.Sheet.Rows[0][0] != "社区" {
				t.Fatal(next.Sheet)
			}
			found, err := SearchFileStream(path, name, "", "社区", 100)
			if err != nil || !strings.Contains(found, "社区") {
				t.Fatal(found, err)
			}
		}
	}
}

func TestReportPDFPagesAndFallback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "report.pdf")
	lines := strings.Split(strings.Repeat("季度复盘 2026\n", 82)+"最终结论", "\n")
	if err := WriteSimplePDF(path, "成本报告", lines); err != nil {
		t.Fatal(err)
	}
	text, n, err := ExtractPDFText(path)
	if err != nil || n != 3 || !strings.Contains(text, "成本报告") || !strings.Contains(text, "最终结论") {
		t.Fatalf("n=%d text %q err=%v", n, []rune(text)[:min(len([]rune(text)), 25)], err)
	}
	bad := PreviewFile("b", filepath.Join(t.TempDir(), "missing"), "file.pdf", protocol.PreviewPdfPages, 0, 0, 1)
	if bad.Mode != protocol.PreviewPdfPages || bad.Reason == nil || bad.Text != nil {
		t.Fatal(bad)
	}
}
