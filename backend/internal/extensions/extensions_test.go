package extensions

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func TestBuiltinSkillsAndConnectorVaultIsolation(t *testing.T) {
	skills := BuiltinSkills()
	if len(skills) != 32 {
		t.Fatalf("expected 32 curated builtin skills, got %d", len(skills))
	}
	inPrompt := 0
	for _, s := range skills {
		if s.IncludeInPrompt {
			inPrompt++
		}
	}
	if inPrompt != 3 {
		t.Fatalf("expected 3 starter skills in prompt, got %d", inPrompt)
	}
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("ext-test-secret-32-bytes-minimum"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	secret := "sk-1234567890abcdefghijklmno"
	badMD := "hardcoded token " + secret
	if _, err := SaveConnector(tn, protocol.UpsertConnectorRequest{ID: "bad", Title: "Bad", Description: "d", ManualMarkdown: &badMD}); err == nil {
		t.Fatal("expected hardcoded secret refusal")
	}
	cv, err := SaveConnector(tn, protocol.UpsertConnectorRequest{ID: "good", Title: "Good", Description: "d", APIKey: &secret})
	if err != nil || !cv.Connected {
		t.Fatalf("expected connected connector: %+v err=%v", cv, err)
	}
	// Frontmatter migration
	sk, err := SaveSkill(tn, protocol.UpsertSkillRequest{
		Name:           "weekly-digest",
		ManualMarkdown: "---\ntitle: 周报生成\ndescription: 汇总本周进展\ncategory: reporting\n---\n# 正文",
	})
	if err != nil || sk.Title != "周报生成" || sk.Category != "reporting" {
		t.Fatalf("unexpected migrated skill: %+v err=%v", sk, err)
	}
	rendered := RenderAllEnabledSkillsForPrompt(tn)
	if !strings.Contains(rendered, "weekly-digest") || !strings.Contains(rendered, "documents") || !strings.Contains(rendered, "read_skill") {
		t.Fatalf("unexpected rendered skill catalog: %s", rendered)
	}
	manual, ok := GetSkillManual(tn, "weekly-digest")
	if !ok || !strings.Contains(manual.ManualMarkdown, "# 正文") {
		t.Fatalf("GetSkillManual failed: ok=%v manual=%+v", ok, manual)
	}
}

func TestMCPParseAndImportVaultIsolation(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("mcp-import-secret-32-bytes-ok!!!"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)

	rawToken := "test-mcp-bearer-sentinel-9988"
	envKey := "test-mcp-env-sentinel-7766"
	jsonCfg := `{
		"mcpServers": {
			"context7": {
				"url": "https://mcp.context7.com/mcp",
				"headers": {"Authorization": "Bearer ` + rawToken + `"}
			},
			"fs-tool": {
				"command": "npx",
				"args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/work"],
				"env": {"API_KEY": "` + envKey + `"}
			}
		}
	}`
	parsed := ParseMCPConfig(tn, jsonCfg)
	if len(parsed.Servers) != 2 || len(parsed.Errors) != 0 {
		t.Fatalf("unexpected ParseMCPConfig result: %+v", parsed)
	}
	for _, s := range parsed.Servers {
		if !s.HasSecret {
			t.Fatalf("expected HasSecret=true on %+v", s)
		}
		if strings.Contains(s.Summary, rawToken) || strings.Contains(s.Summary, envKey) {
			t.Fatalf("plaintext secret leaked in summary: %+v", s)
		}
	}

	// Bare HTTPS URL and bare npx stdio command
	pURL := ParseMCPConfig(tn, "https://mcp.example.com/mcp")
	if len(pURL.Servers) != 1 || pURL.Servers[0].Transport != protocol.TransportMCPHTTP || pURL.Servers[0].ID != "example" {
		t.Fatalf("unexpected bare URL parse: %+v", pURL)
	}
	pStdio := ParseMCPConfig(tn, "npx -y @modelcontextprotocol/server-filesystem /docs")
	if len(pStdio.Servers) != 1 || pStdio.Servers[0].Transport != protocol.TransportMCPStdio || pStdio.Servers[0].ID != "server-filesystem" {
		t.Fatalf("unexpected bare stdio parse: %+v", pStdio)
	}

	// Import stores secrets strictly in Vault; connector.json contains NO plaintext secrets.
	imp := ImportMCPConfig(tn, protocol.ImportMCPRequest{Raw: jsonCfg})
	if len(imp.Imported) != 2 || len(imp.Errors) != 0 {
		t.Fatalf("unexpected ImportMCPConfig result: %+v", imp)
	}
	for _, id := range []string{"context7", "fs-tool"} {
		rawDisk, rerr := os.ReadFile(filepath.Join(tn.Dir, ".oka", "connectors", id, "connector.json"))
		if rerr != nil {
			t.Fatal(rerr)
		}
		diskStr := string(rawDisk)
		if strings.Contains(diskStr, rawToken) || strings.Contains(diskStr, envKey) {
			t.Fatalf("plaintext secret leaked into %s/connector.json", id)
		}
	}
	var v vault.SQLiteVault
	if pt, ok, _ := v.Get(tn.DB, tn.Cipher, "connector:context7"); !ok || string(pt) != rawToken {
		t.Fatalf("expected context7 token in Vault, ok=%v", ok)
	}
	if pt, ok, _ := v.Get(tn.DB, tn.Cipher, "connector:fs-tool:env:API_KEY"); !ok || string(pt) != envKey {
		t.Fatalf("expected fs-tool API_KEY in Vault, ok=%v", ok)
	}

	// Conflict detection & overwrite=false skip
	reparse := ParseMCPConfig(tn, jsonCfg)
	if !reparse.Servers[0].Conflict || !reparse.Servers[1].Conflict {
		t.Fatalf("expected Conflict=true on existing connectors: %+v", reparse.Servers)
	}
	skipped := ImportMCPConfig(tn, protocol.ImportMCPRequest{Raw: jsonCfg, Overwrite: false})
	if len(skipped.Skipped) != 2 || len(skipped.Imported) != 0 {
		t.Fatalf("expected 2 skipped when overwrite=false: %+v", skipped)
	}
}

func makeZipBytes(t *testing.T, entries map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestSkillImportMarkdownZipAndFileRead(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("skill-import-secret-32-bytes-ok!"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)

	// 1. Markdown import with frontmatter + protected_paths
	md := "---\nname: finance-audit\ntitle: 财务审计\ndescription: 核对账务报表\nprotected_paths:\n  - ledger/*.xlsx\n---\n# 操作说明\n严格核对科目。"
	sk, err := ImportSkillMarkdown(tn, "", md, nil)
	if err != nil {
		t.Fatal(err)
	}
	if sk.ID != "finance-audit" || sk.Title != "财务审计" || len(sk.ProtectedPaths) != 1 || sk.ProtectedPaths[0] != "ledger/*.xlsx" {
		t.Fatalf("unexpected imported markdown skill: %+v", sk)
	}

	// 2. Safe zip import with references/guide.md
	zBytes := makeZipBytes(t, map[string]string{
		"tax-helper/SKILL.md":            "---\nname: tax-helper\ndescription: 税务申报助手\n---\n# 税务指南",
		"tax-helper/references/guide.md": "## 申报流程\n第一步导出流水。",
	})
	zsk, err := ImportSkillFromZip(tn, "", zBytes, nil)
	if err != nil {
		t.Fatal(err)
	}
	if zsk.ID != "tax-helper" || len(zsk.References) != 2 {
		t.Fatalf("expected tax-helper with SKILL.md and references/guide.md, got %+v", zsk)
	}
	fileResp, err := ReadSkillFile(tn, "tax-helper", "references/guide.md")
	if err != nil || !fileResp.IsMarkdown || !strings.Contains(fileResp.Content, "申报流程") {
		t.Fatalf("ReadSkillFile failed: %+v err=%v", fileResp, err)
	}
	// Traversal rejected
	if _, err := ReadSkillFile(tn, "tax-helper", "../../etc/passwd"); err == nil {
		t.Fatal("expected traversal rejection in ReadSkillFile")
	}

	// 3. Zip-Slip rejected
	badZip := makeZipBytes(t, map[string]string{
		"SKILL.md":         "---\nname: evil\ndescription: bad\n---\nhi",
		"../evil/pwn.txt":  "boom",
	})
	if _, err := ImportSkillFromZip(tn, "", badZip, nil); err == nil {
		t.Fatal("expected Zip-Slip archive to be rejected")
	}
}
