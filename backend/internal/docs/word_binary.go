package docs

import (
	"encoding/binary"
	"errors"
	"io"
	"os"
	"strings"
	"unicode/utf16"

	"github.com/richardlehane/mscfb"
	"golang.org/x/text/encoding/charmap"
)

var errWord = errors.New("此 Word 文档已加密、损坏或格式不受支持，请另存为 DOCX 后重试")

func wordText(path, ext string) (string, error) {
	if ext == ".docx" {
		return ExtractDOCXText(path)
	}
	return binaryWordText(path)
}

// Word 97–2003 main story only. Follow the current piece table rather than
// scanning deleted text, object streams, macros or earlier saved versions.
// [MS-DOC] 2.4.1 https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-doc/01d5d8c4-cf9c-4ef9-80fd-439e763cfe01
func binaryWordText(path string) (text string, err error) {
	defer func() {
		if recover() != nil {
			text, err = "", errWord
		}
	}()
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() > MaxUploadBytes {
		return "", errWord
	}
	compound, err := mscfb.New(f)
	if err != nil {
		return "", errWord
	}
	read := func(name string) ([]byte, error) {
		for _, part := range compound.File {
			if part.Name != name || len(part.Path) != 0 {
				continue
			}
			if part.Size < 1 || part.Size > st.Size() {
				return nil, errWord
			}
			b := make([]byte, part.Size)
			if _, err := io.ReadFull(part, b); err != nil {
				return nil, errWord
			}
			return b, nil
		}
		return nil, errWord
	}
	doc, err := read("WordDocument")
	le := binary.LittleEndian
	if err != nil || len(doc) < 426 || le.Uint16(doc) != 0xa5ec || le.Uint16(doc[2:]) < 0xc1 {
		return "", errWord
	}
	flags := le.Uint16(doc[10:])
	if flags&0x8100 != 0 {
		return "", errWord
	}
	tableName := "0Table"
	if flags&0x200 != 0 {
		tableName = "1Table"
	}
	tbl, err := read(tableName)
	if err != nil {
		return "", err
	}
	// FibRgLw97.ccpText and FibRgFcLcb97.fcClx/lcbClx.
	start, n := le.Uint32(doc[418:]), le.Uint32(doc[422:])
	if uint64(start)+uint64(n) > uint64(len(tbl)) {
		return "", errWord
	}
	return wordPieces(doc, tbl[start:start+n], le.Uint32(doc[76:]))
}

func wordPieces(doc, clx []byte, length uint32) (string, error) {
	le := binary.LittleEndian
	if length > maxDocOutputBytes {
		return "", errWord
	}
	for len(clx) >= 3 && clx[0] == 1 {
		n := 3 + int(le.Uint16(clx[1:]))
		if n > len(clx) {
			return "", errWord
		}
		clx = clx[n:]
	}
	if len(clx) < 9 || clx[0] != 2 || int(le.Uint32(clx[1:])) != len(clx)-5 {
		return "", errWord
	}
	plc := clx[5:]
	count := (len(plc) - 4) / 12
	if count > 100000 || (len(plc)-4)%12 != 0 || le.Uint32(plc) != 0 || le.Uint32(plc[4*count:]) < length {
		return "", errWord
	}
	var out strings.Builder
	for i := 0; i < count; i++ {
		first := le.Uint32(plc[4*i:])
		if first >= length {
			break
		}
		last := min(length, le.Uint32(plc[4*(i+1):]))
		if last < first {
			return "", errWord
		}
		fc := le.Uint32(plc[4*(count+1)+8*i+2:])
		off := int(fc & 0x3fffffff)
		chars := int(last - first)
		if fc&0x40000000 != 0 {
			off /= 2
			if off > len(doc) || chars > len(doc)-off {
				return "", errWord
			}
			for _, b := range doc[off : off+chars] {
				out.WriteRune(charmap.Windows1252.DecodeByte(b))
			}
		} else {
			if off > len(doc) || chars > (len(doc)-off)/2 {
				return "", errWord
			}
			units := make([]uint16, chars)
			for j := range units {
				units[j] = le.Uint16(doc[off+2*j:])
			}
			out.WriteString(string(utf16.Decode(units)))
		}
		if out.Len() > maxDocOutputBytes {
			return "", errWord
		}
	}
	// Suppress field instructions. Retain only their visible results.
	depth := 0
	text := strings.Map(func(r rune) rune {
		switch r {
		case 0x13:
			depth++
			return -1
		case 0x14, 0x15:
			if depth > 0 {
				depth--
			}
			return -1
		}
		if depth > 0 {
			return -1
		}
		switch r {
		case '\r', '\v', '\f':
			return '\n'
		case '\t', 7:
			return '\t'
		}
		if r < 32 {
			return -1
		}
		return r
	}, out.String())
	return strings.TrimSpace(text), nil
}
