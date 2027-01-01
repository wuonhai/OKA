package channels

import (
	"strings"
	"testing"

	"github.com/wuonhai/oka/internal/protocol"
)

func TestPlainReply(t *testing.T) {
	table := "|渠道|成本|\n|---|---:|\n|搜索|12 元|\n|社区|20 元|"
	for _, b := range []protocol.MessageBlock{
		{Type: "text", Markdown: table},
		{Type: "table", Headers: []string{"渠道", "成本"}, Rows: [][]string{{"搜索", "12 元"}, {"社区", "20 元"}}},
	} {
		got := PlainReply([]protocol.MessageBlock{{Type: "text", Markdown: "**搜索最低**"}, b, {Type: "widget", Markdown: "<script>not sent</script>"}, {Type: "tool_capsule", Markdown: "private"}})
		for _, s := range []string{"搜索最低", "渠道 搜索，成本 12 元", "渠道 社区，成本 20 元", "网页端"} {
			if !strings.Contains(got, s) {
				t.Errorf("missing %q in %q", s, got)
			}
		}
		if strings.ContainsAny(got, "*|<") || strings.Contains(got, "private") {
			t.Fatal(got)
		}
	}
	for _, s := range []string{"~~~widget\n{\"data\":\"hidden\"}\n~~~", "~~~json\n{\"type\":\"living_ui\",\"data\":\"hidden\"}\n~~~", "<script>hidden</script>", `{"widgetId":"hidden"}`} {
		if got := PlainMarkdown(s); got != viewInWeb {
			t.Errorf("unexpected payload %q", got)
		}
	}
	for _, separator := range []string{"\n", "\n\n", " "} {
		got := PlainMarkdown("搜索最低" + separator + `{"type":"living_ui","data":"hidden"}`)
		if got != "搜索最低\n"+viewInWeb {
			t.Errorf("unexpected mixed reply %q", got)
		}
	}
	if got := PlainMarkdown("~~~python\nprint(42)\n~~~"); got != "print(42)" {
		t.Fatal(got)
	}
}
