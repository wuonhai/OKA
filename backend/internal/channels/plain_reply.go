package channels

import (
	"fmt"
	"strings"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	ext "github.com/yuin/goldmark/extension/ast"
	gmtext "github.com/yuin/goldmark/text"
)

var imMarkdown = goldmark.New(goldmark.WithExtensions(extension.Table, extension.Strikethrough))

const viewInWeb = "交互内容请在 OKA 网页端查看。"

func plainTable(headers []string, rows [][]string) string {
	var lines []string
	for i, row := range rows {
		if i == 20 {
			lines = append(lines, fmt.Sprintf("共 %d 行，完整表格请在 OKA 网页端查看。", len(rows)))
			break
		}
		var fields []string
		for j, value := range row {
			label := fmt.Sprintf("第%d列", j+1)
			if j < len(headers) && strings.TrimSpace(headers[j]) != "" {
				label = strings.TrimSpace(headers[j])
			}
			value = strings.TrimSpace(value)
			if value == "" {
				value = "—"
			}
			fields = append(fields, label+" "+value)
		}
		if len(fields) > 0 {
			lines = append(lines, strings.Join(fields, "，"))
		}
	}
	if len(rows) == 0 {
		return strings.Join(headers, "、")
	}
	return strings.Join(lines, "\n")
}

// PlainReply is the delivery boundary for immediate, late and scheduled IM
// responses. Only user-visible text, table values and file names can cross.
func PlainReply(blocks []protocol.MessageBlock) string {
	var parts []string
	for _, b := range blocks {
		switch b.Type {
		case "text":
			if s := PlainMarkdown(b.Markdown); s != "" {
				parts = append(parts, s)
			}
		case "table":
			if b.Title != nil {
				parts = append(parts, *b.Title)
			}
			parts = append(parts, plainTable(b.Headers, b.Rows))
		case "artifact", "image", "video":
			name := "文件"
			if b.Title != nil && *b.Title != "" {
				name = *b.Title
			}
			parts = append(parts, "请在 OKA 资源库查看「"+name+"」。")
		case "widget", "living_ui":
			parts = append(parts, viewInWeb)
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n\n"))
}

func PlainMarkdown(text string) string {
	text = strings.TrimSpace(text)
	if text == "" {
		return ""
	}
	if widgetPayload(text) {
		return viewInWeb
	}
	src := []byte(text)
	root := imMarkdown.Parser().Parse(gmtext.NewReader(src))
	var out strings.Builder
	_ = ast.Walk(root, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			switch v := n.(type) {
			case *ast.Paragraph, *ast.Heading, *ast.ListItem, *ast.TextBlock, *ext.Table, *ast.FencedCodeBlock, *ast.CodeBlock, *ast.HTMLBlock:
				out.WriteByte('\n')
			case *ast.Link:
				url := string(v.Destination)
				if strings.HasPrefix(url, "https://") || strings.HasPrefix(url, "http://") {
					out.WriteString(" (" + url + ")")
				}
			}
			return ast.WalkContinue, nil
		}
		switch v := n.(type) {
		case *ast.Paragraph, *ast.TextBlock, *ast.CodeBlock:
			body := string(v.Lines().Value(src))
			if i := strings.IndexAny(body, "{["); i >= 0 && widgetPayload(body[i:]) {
				if intro := strings.TrimSpace(body[:i]); intro != "" {
					out.WriteString(intro + "\n")
				}
				out.WriteString(viewInWeb)
				return ast.WalkSkipChildren, nil
			}
			if n.Kind() == ast.KindCodeBlock {
				out.WriteString(body)
			}
		case *ext.Table:
			var headers []string
			var rows [][]string
			for row := v.FirstChild(); row != nil; row = row.NextSibling() {
				var values []string
				for cell := row.FirstChild(); cell != nil; cell = cell.NextSibling() {
					values = append(values, strings.ReplaceAll(string(cell.Text(src)), `\|`, "|"))
				}
				if _, ok := row.(*ext.TableHeader); ok {
					headers = values
				} else {
					rows = append(rows, values)
				}
			}
			out.WriteString(plainTable(headers, rows))
			return ast.WalkSkipChildren, nil
		case *ast.Text:
			out.Write(v.Segment.Value(src))
			if v.SoftLineBreak() || v.HardLineBreak() {
				out.WriteByte('\n')
			}
		case *ast.String:
			out.Write(v.Value)
		case *ast.AutoLink:
			out.Write(v.Label(src))
		case *ast.ListItem:
			out.WriteString("• ")
		case *ast.FencedCodeBlock:
			s := string(v.Lines().Value(src))
			switch strings.ToLower(string(v.Language(src))) {
			case "widget", "show_widget", "living_ui", "living-ui", "html", "mermaid", "chart", "jsx", "tsx", "svg":
				out.WriteString(viewInWeb)
			default:
				if widgetPayload(s) {
					out.WriteString(viewInWeb)
				} else {
					out.WriteString(s)
				}
			}
		case *ast.HTMLBlock:
			out.WriteString(viewInWeb)
		}
		return ast.WalkContinue, nil
	})
	return strings.TrimSpace(out.String())
}

func widgetPayload(s string) bool {
	trimmed := strings.TrimSpace(s)
	if !strings.HasPrefix(trimmed, "{") && !strings.HasPrefix(trimmed, "[") {
		return false
	}
	for _, key := range []string{`"show_widget"`, `"widget"`, `"living_ui"`, `"living-ui"`, `"widgetId"`, `"genUi"`} {
		if strings.Contains(trimmed, key) {
			return true
		}
	}
	return false
}
