package config

import (
	"strings"
	"testing"

	"github.com/wuonhai/oka/internal/protocol"
)

func TestLoadWithTOMLAndEnvOverrides(t *testing.T) {
	raw := `
bind = "127.0.0.1:9000"
mode = "server"
data_dir = "./custom-data"
frame_ancestors = ["'self'", "https://app.example.com"]
signup_mode = "invite_only"
invite_codes = ["INV-1"]

[owner]
username = "root"
password = "secret-password"

[benchmark]
base_url = "https://bench.example.com/v1"
key = "sk-bench-dummy"
model_name = "deepseek-v4-1-flash"
`
	env := map[string]string{
		"OKA_BIND":       "0.0.0.0:7799",
		"OKA_OWNER_USERNAME": "envowner",
		"OKA_OWNER_PASSWORD": "envpassword",
	}
	cfg, err := LoadWith(raw, func(k string) (string, bool) {
		v, ok := env[k]
		return v, ok
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if cfg.Bind != "0.0.0.0:7799" || cfg.Mode != protocol.ServerModeServer {
		t.Fatalf("unexpected bind/mode: %+v", cfg)
	}
	if cfg.Owner == nil || cfg.Owner.Username != "envowner" {
		t.Fatalf("expected env owner override, got %+v", cfg.Owner)
	}
	if len(cfg.Providers) != 1 || cfg.Providers[0].ID != "benchmark" {
		t.Fatalf("expected legacy benchmark section parsed, got %+v", cfg.Providers)
	}
	if strings.Contains(cfg.RedactedString(), "envpassword") || strings.Contains(cfg.RedactedString(), "sk-bench-dummy") {
		t.Fatal("secret leaked in RedactedString()")
	}
	if !strings.Contains(cfg.CSPHeader(), "https://app.example.com") {
		t.Fatalf("unexpected CSP: %s", cfg.CSPHeader())
	}
}
