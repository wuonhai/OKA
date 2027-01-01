package docs

import (
	"bytes"
	"fmt"
	"os"
	"strings"
)

// WriteSimplePDF writes a paginated text report. Use an explicit Unicode
// mapping for the standard simplified Chinese CID font so that copy, search
// and the text-only preview see the same characters as the page renderer.
func WriteSimplePDF(path, title string, lines []string) error {
	var pages []string
	var stream strings.Builder
	var used []rune
	seen := map[rune]bool{}
	lineNum := 0
	emit := func(line string) {
		if lineNum == 0 {
			stream.WriteString("BT 48 788 Td 18 TL\n")
		}
		// Hex strings keep PDF delimiters in user text inert.
		font := 0
		for _, r := range line {
			next := 1
			if r > 126 {
				next = 2
			}
			if font != next {
				if font != 0 {
					stream.WriteString("> Tj\n")
				}
				font = next
				fmt.Fprintf(&stream, "/F%d 11 Tf <", font)
			}
			if font == 1 {
				fmt.Fprintf(&stream, "%02X", r)
			} else {
				if !seen[r] {
					used = append(used, r)
					seen[r] = true
				}
				fmt.Fprintf(&stream, "%04X", r)
			}
		}
		if font != 0 {
			stream.WriteString("> Tj\n")
		}
		stream.WriteString("T*\n")
		lineNum++
		if lineNum == 41 {
			pages = append(pages, stream.String()+"ET\n")
			lineNum = 0
			stream.Reset()
		}
	}
	if title != "" {
		lines = append([]string{title}, lines...)
	}
	for _, line := range lines {
		var part strings.Builder
		width := 0
		for _, r := range strings.ReplaceAll(line, "\t", "    ") {
			if r == '\r' {
				continue
			}
			if r == '\n' {
				emit(part.String())
				part.Reset()
				width = 0
				continue
			}
			if r < 32 || r > 0xffff {
				return fmt.Errorf("PDF 不支持字符 U+%04X，请改用 DOCX", r)
			}
			units := 2
			if r >= 32 && r <= 126 && !strings.ContainsRune("WMmw@%", r) {
				units = 1
			}
			if width+units > 78 {
				emit(part.String())
				part.Reset()
				width = 0
			}
			part.WriteRune(r)
			width += units
		}
		emit(part.String())
	}
	if lineNum > 0 || len(pages) == 0 {
		pages = append(pages, stream.String()+"ET\n")
	}
	var cmap strings.Builder
	cmap.WriteString("/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /OkaUnicode def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n")
	for len(used) > 0 {
		n := min(100, len(used))
		fmt.Fprintf(&cmap, "%d beginbfchar\n", n)
		for _, r := range used[:n] {
			fmt.Fprintf(&cmap, "<%04X> <%04X>\n", r, r)
		}
		cmap.WriteString("endbfchar\n")
		used = used[n:]
	}
	cmap.WriteString("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n")
	asStream := func(s string) string { return fmt.Sprintf("<< /Length %d >>\nstream\n%sendstream", len(s), s) }
	objs := []string{
		"<< /Type /Catalog /Pages 2 0 R >>", "",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] /ToUnicode 6 0 R >>",
		"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 /FontDescriptor 7 0 R >>",
		asStream(cmap.String()),
		"<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >>",
	}
	var kids strings.Builder
	for _, s := range pages {
		fmt.Fprintf(&kids, "%d 0 R ", len(objs)+1)
		objs = append(objs, fmt.Sprintf("<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /MediaBox [0 0 595 842] /Contents %d 0 R >>", len(objs)+2), asStream(s))
	}
	objs[1] = fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", kids.String(), len(pages))
	var out bytes.Buffer
	out.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objs))
	for i, obj := range objs {
		offsets[i] = out.Len()
		fmt.Fprintf(&out, "%d 0 obj\n%s\nendobj\n", i+1, obj)
	}
	xref := out.Len()
	fmt.Fprintf(&out, "xref\n0 %d\n0000000000 65535 f \n", len(objs)+1)
	for _, off := range offsets {
		fmt.Fprintf(&out, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&out, "trailer << /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objs)+1, xref)
	return os.WriteFile(path, out.Bytes(), 0o600)
}
