package docs

import (
	"archive/zip"
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

func createZipBombFile(t *testing.T, path, entryName string, uncompressedBytes int) int64 {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	if strings.HasSuffix(path, ".xlsx") {
		w1, _ := zw.Create("xl/workbook.xml")
		_, _ = w1.Write([]byte(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Bomb" sheetId="1" r:id="rId1"/></sheets></workbook>`))
		w2, _ := zw.Create("xl/_rels/workbook.xml.rels")
		_, _ = w2.Write([]byte(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`))
	}
	w, err := zw.Create(entryName)
	if err != nil {
		t.Fatal(err)
	}
	chunk := bytes.Repeat([]byte("A"), 64*1024)
	rem := uncompressedBytes
	for rem > 0 {
		n := len(chunk)
		if rem < n {
			n = rem
		}
		if _, err := w.Write(chunk[:n]); err != nil {
			t.Fatal(err)
		}
		rem -= n
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return int64(buf.Len())
}

func TestDocs_ZipBomb_XLSX_DOCX(t *testing.T) {
	dir := t.TempDir()
	const bombSize = 260 * 1024 * 1024 // > 256 MiB decompressed

	// DOCX bomb
	docxPath := filepath.Join(dir, "bomb.docx")
	compDocx := createZipBombFile(t, docxPath, "word/document.xml", bombSize)
	runtime.GC()
	var mBefore, mAfter runtime.MemStats
	runtime.ReadMemStats(&mBefore)
	start := time.Now()
	_, err := ExtractDOCXText(docxPath)
	dur := time.Since(start)
	runtime.ReadMemStats(&mAfter)
	if err == nil {
		t.Fatalf("expected DOCX zip bomb rejected (compressed=%d bytes)", compDocx)
	}
	heapDelta := int64(mAfter.HeapAlloc) - int64(mBefore.HeapAlloc)
	if dur >= 100*time.Millisecond || heapDelta >= 32<<20 {
		t.Fatalf("DOCX bomb rejection too slow or heavy: dur=%s heapDelta=%dB compressed=%dB err=%v", dur, heapDelta, compDocx, err)
	}

	// XLSX bomb
	xlsxPath := filepath.Join(dir, "bomb.xlsx")
	compXlsx := createZipBombFile(t, xlsxPath, "xl/worksheets/sheet1.xml", bombSize)
	runtime.GC()
	runtime.ReadMemStats(&mBefore)
	start = time.Now()
	_, err = ReadXLSXPage("bomb", xlsxPath, 0, 0, 20)
	dur = time.Since(start)
	runtime.ReadMemStats(&mAfter)
	if err == nil {
		t.Fatalf("expected XLSX zip bomb rejected (compressed=%d bytes)", compXlsx)
	}
	heapDelta = int64(mAfter.HeapAlloc) - int64(mBefore.HeapAlloc)
	if dur >= 100*time.Millisecond || heapDelta >= 32<<20 {
		t.Fatalf("XLSX bomb rejection too slow or heavy: dur=%s heapDelta=%dB compressed=%dB err=%v", dur, heapDelta, compXlsx, err)
	}
	t.Logf("ZIP bomb rejected cleanly: docxCompressed=%dB xlsxCompressed=%dB lastDur=%s lastErr=%v", compDocx, compXlsx, dur, err)
}

func TestDocs_XLSX_SparseCellsAndRels(t *testing.T) {
	dir := t.TempDir()
	xp := filepath.Join(dir, "sparse.xlsx")
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(content))
	}
	add("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="CustomRel" sheetId="1" r:id="rId99"/></sheets></workbook>`)
	add("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId99" Target="worksheets/customSheet.xml"/></Relationships>`)
	add("xl/worksheets/customSheet.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ColA</t></is></c><c r="C1" t="inlineStr"><is><t>ColC</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>valA</t></is></c><c r="D2" t="inlineStr"><is><t>valD</t></is></c></row></sheetData></worksheet>`)
	_ = zw.Close()
	if err := os.WriteFile(xp, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	pg, err := ReadXLSXPage("sp", xp, 0, 0, 10)
	if err != nil {
		t.Fatalf("ReadXLSXPage failed: %v", err)
	}
	if len(pg.Headers) != 3 || pg.Headers[0] != "ColA" || pg.Headers[1] != "" || pg.Headers[2] != "ColC" {
		t.Fatalf("sparse headers mismatch: %+v", pg.Headers)
	}
	if len(pg.Rows) != 1 || len(pg.Rows[0]) != 4 || pg.Rows[0][0] != "valA" || pg.Rows[0][1] != "" || pg.Rows[0][2] != "" || pg.Rows[0][3] != "valD" {
		t.Fatalf("sparse row mismatch: %+v", pg.Rows)
	}
}

func BenchmarkDocs_64MiB_SearchAndPreview(b *testing.B) {
	dir := b.TempDir()
	csvPath := filepath.Join(dir, "huge_64m.csv")
	f, err := os.Create(csvPath)
	if err != nil {
		b.Fatal(err)
	}
	_, _ = f.WriteString("id,dept,note\n")
	line := "10001,finance,ordinary invoice ledger record padding 0123456789abcdef0123456789abcdef\n"
	target := int64(64 * 1024 * 1024)
	written := int64(len("id,dept,note\n"))
	needleWritten := false
	for written < target {
		if !needleWritten && written > target-1024*1024 {
			s := "99999,audit,NEEDLE_64M_ROW=OK\n"
			_, _ = f.WriteString(s)
			written += int64(len(s))
			needleWritten = true
			continue
		}
		_, _ = f.WriteString(line)
		written += int64(len(line))
	}
	_ = f.Close()

	b.Run("summary", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			sum := InspectUploadSummary(csvPath, "huge_64m.csv", "text/csv")
			if sum == "" {
				b.Fatal("empty summary")
			}
		}
	})
	b.Run("preview_page", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			pv := PreviewFile("big", csvPath, "huge_64m.csv", protocol.PreviewSheetTable, 0, 10, 20)
			if pv.Sheet == nil || len(pv.Sheet.Rows) != 20 {
				b.Fatalf("unexpected csv preview: %+v", pv.Sheet)
			}
		}
	})
	b.Run("search_stream", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			hits, err := SearchFileStream(csvPath, "huge_64m.csv", "text/csv", "NEEDLE_64M_ROW", 4000)
			if err != nil || !strings.Contains(hits, "NEEDLE_64M_ROW=OK") {
				b.Fatalf("search failed: %q err=%v", hits, err)
			}
		}
	})
	_ = fmt.Sprintf("%d", target)
}
