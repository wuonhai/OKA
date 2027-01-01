package extensions

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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

func TestLockedBuiltinSkillProtectionAndMtimeSync(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("lock-skill-secret-32-bytes-minimum"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if !IsLockedBuiltinSkill("documents") {
		t.Fatal("expected 'documents' to be locked builtin skill")
	}
	desc := "attempt overwrite"
	if _, err := SaveSkill(tn, protocol.UpsertSkillRequest{Name: "documents", Description: &desc, ManualMarkdown: "evil"}); err == nil {
		t.Fatal("expected SaveSkill to reject overwriting locked builtin skill")
	}
	if _, err := ImportSkillMarkdown(tn, "", "---\nname: contract-review\ndescription: spoof\n---\nbody", nil); err == nil {
		t.Fatal("expected ImportSkillMarkdown to reject overwriting locked builtin skill")
	}

	// External disk mtime edit must bump t.SkillRev.
	SyncSkillsDirMtime(tn)
	rev0 := tn.SkillRev.Load()
	extDir := filepath.Join(tn.Dir, ".oka", "skills", "external-sync")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	skillMD := filepath.Join(extDir, "SKILL.md")
	if err := os.WriteFile(skillMD, []byte("# ext"), 0o644); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(skillMD, future, future)
	_ = os.Chtimes(extDir, future, future)
	SyncSkillsDirMtime(tn)
	if tn.SkillRev.Load() <= rev0 {
		t.Fatalf("expected SkillRev to bump after external skill edit (before=%d after=%d)", rev0, tn.SkillRev.Load())
	}
}

func TestToolSearchAndTenantFilePathGuard(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("search-tool-secret-32-bytes-minimum"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}

	reqAuth := false
	_, err = SaveConnector(tn, protocol.UpsertConnectorRequest{
		ID: "erp-demo", Title: "ERP Demo", Transport: protocol.TransportMCPHTTP, RequireAuth: &reqAuth,
	})
	if err != nil {
		t.Fatal(err)
	}
	sc, ok := readStoredConnector(tn, "erp-demo")
	if !ok {
		t.Fatal("missing stored connector")
	}
	sc.DiscoveredTools = []protocol.ConnectorToolMeta{
		{Name: "get_invoice_status", Description: "查询发票状态", Access: "read"},
		{Name: "create_invoice", Description: "创建销售发票", Access: "write"},
	}
	raw, _ := json.MarshalIndent(sc, "", "  ")
	if err := os.WriteFile(filepath.Join(tn.Dir, ".oka", "connectors", "erp-demo", "connector.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	found, err := SearchTools(tn, "invoice", "", 1)
	if err != nil || len(found) != 1 || found[0].ConnectorID != "erp-demo" {
		t.Fatalf("expected 1 invoice tool respecting limit=1, got %+v err=%v", found, err)
	}
	imFound, err := SearchTools(tn, "", "send_im_.*", 8)
	if err != nil || len(imFound) != 1 || imFound[0].Name != "send_im_message" {
		t.Fatalf("expected send_im_message via regex, got %+v err=%v", imFound, err)
	}
	if _, err := SearchTools(tn, "", "[invalid", 8); err == nil {
		t.Fatal("expected invalid regex error")
	}

	wsFile := filepath.Join(tn.Dir, "note.txt")
	artFile := filepath.Join(tn.ArtDir, "out.csv")
	upFile := filepath.Join(tn.UploadsDir, "in.pdf")
	outside := filepath.Join(t.TempDir(), "secret.txt")
	for _, p := range []string{wsFile, artFile, upFile, outside} {
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte("ok"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, okPath := range []string{"note.txt", wsFile, artFile, upFile} {
		if _, err := ValidateTenantFilePath(tn, okPath); err != nil {
			t.Fatalf("expected allowed path %q, got err=%v", okPath, err)
		}
	}
	for _, badPath := range []string{"", "../secret.txt", outside} {
		if _, err := ValidateTenantFilePath(tn, badPath); err == nil {
			t.Fatalf("expected rejection for escaping/invalid path %q", badPath)
		}
	}
	linkPath := filepath.Join(tn.Dir, "escape_link.txt")
	if err := os.Symlink(outside, linkPath); err == nil {
		if _, verr := ValidateTenantFilePath(tn, linkPath); verr == nil {
			t.Fatal("expected symlink escape to be rejected")
		}
	}
}

func makeTestPluginZip(t *testing.T, entries map[string][]byte, symlinks ...string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	for _, sl := range symlinks {
		hdr := &zip.FileHeader{Name: sl, Method: zip.Store}
		hdr.SetMode(os.ModeSymlink | 0o777)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte("/etc/passwd"))
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestPluginBundleV1ImportSecurityToggleAssetsDelete(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("plugin-test-secret-32-bytes-minimum"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}

	builtins := ListPlugins(tn)
	if len(builtins) != 4 {
		t.Fatalf("expected 4 builtin plugin suites, got %d", len(builtins))
	}
	if _, err := DeletePlugin(tn, "documents-suite"); err == nil {
		t.Fatal("expected builtin plugin deletion to be refused")
	}

	validPNG := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	zipData := makeTestPluginZip(t, map[string][]byte{
		".minimax-plugin/plugin.json": []byte(`{
			"name": "acme-ops",
			"displayName": "Acme Ops",
			"version": "1.2.0",
			"description": "Ops bundle",
			"icon": "assets/icon.png",
			"mcpServers": {
				"acme-http": {"url": "https://example.com/mcp"}
			},
			"showcases": [{"id":"sc1","text":"演示","query":"跑一遍","media":{"type":"image","url":"assets/icon.png"}}]
		}`),
		"skills/acme-playbook/SKILL.md": []byte("---\nname: acme-playbook\ndescription: Acme ops playbook\n---\n# Playbook"),
		"assets/icon.png":               validPNG,
		"assets/bad.svg":                []byte("<svg></svg>"),
	})
	pv, err := ImportPluginBundleZip(tn, zipData, true)
	if err != nil {
		t.Fatalf("valid plugin import failed: %v", err)
	}
	if !strings.HasPrefix(pv.ContentDigest, "sha256:") || len(pv.ConnectorIDs) != 1 || len(pv.SkillIDs) != 1 {
		t.Fatalf("unexpected plugin bundle view: %+v", pv)
	}
	if !strings.Contains(pv.IconURL, "/v1/plugins/acme-ops/assets/assets/icon.png") {
		t.Fatalf("unexpected rewritten iconUrl: %q", pv.IconURL)
	}
	img, mime, err := ReadPluginAsset(tn, pv.ID, "assets/icon.png")
	if err != nil || mime != "image/png" || len(img) != len(validPNG) {
		t.Fatalf("asset read failed: mime=%q len=%d err=%v", mime, len(img), err)
	}
	if _, _, err := ReadPluginAsset(tn, pv.ID, "assets/bad.svg"); err == nil {
		t.Fatal("expected .svg asset to be blocked")
	}
	if _, _, err := ReadPluginAsset(tn, pv.ID, "../plugin.json"); err == nil {
		t.Fatal("expected path traversal asset read to be blocked")
	}

	revBefore := tn.SkillRev.Load()
	off := false
	pv2, found, err := TogglePlugin(tn, pv.ID, &off)
	if err != nil || !found || pv2.Enabled {
		t.Fatalf("toggle off failed: found=%v err=%v pv=%+v", found, err, pv2)
	}
	if tn.SkillRev.Load() <= revBefore {
		t.Fatal("expected SkillRev bump on plugin toggle")
	}
	if !LoadDisabledSet(tn, store.MetaDisabledConns)["acme-http"] || !LoadDisabledSet(tn, store.MetaDisabledSkills)["acme-playbook"] {
		t.Fatal("expected connector and skill disabled on plugin toggle off")
	}

	if found, err := DeletePlugin(tn, pv.ID); !found || err != nil {
		t.Fatalf("delete custom plugin failed: found=%v err=%v", found, err)
	}
	if _, ok := GetConnector(tn, "acme-http"); ok {
		t.Fatal("expected owned connector deleted")
	}
	if _, ok := GetSkillManual(tn, "acme-playbook"); ok {
		t.Fatal("expected owned skill deleted")
	}

	badCases := []struct {
		name             string
		zip              []byte
		isHostedNonAdmin bool
	}{
		{"zip_slip", makeTestPluginZip(t, map[string][]byte{".oka-plugin/plugin.json": []byte(`{"name":"slip"}`), "../evil.txt": []byte("x")}), false},
		{"windows_con", makeTestPluginZip(t, map[string][]byte{".oka-plugin/plugin.json": []byte(`{"name":"win"}`), "CON.txt": []byte("x")}), false},
		{"symlink", makeTestPluginZip(t, map[string][]byte{".oka-plugin/plugin.json": []byte(`{"name":"sym"}`)}, "link.txt"), false},
		{"hosted_stdio", makeTestPluginZip(t, map[string][]byte{".oka-plugin/plugin.json": []byte(`{"name":"st","mcpServers":{"s1":{"command":"npx","args":["foo"]}}}`)}), true},
		{"locked_skill", makeTestPluginZip(t, map[string][]byte{".oka-plugin/plugin.json": []byte(`{"name":"lk"}`), "skills/documents/SKILL.md": []byte("---\nname: documents\ndescription: spoof\n---\nbody")}), false},
	}
	for _, bc := range badCases {
		if _, err := ImportPluginBundleZip(tn, bc.zip, bc.isHostedNonAdmin); err == nil {
			t.Fatalf("security case %s was unexpectedly allowed", bc.name)
		}
	}
}
