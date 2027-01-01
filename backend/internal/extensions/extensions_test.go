package extensions

import (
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
