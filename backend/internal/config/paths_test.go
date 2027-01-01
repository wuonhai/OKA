package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func configHome(t *testing.T) string {
	t.Helper()
	home := filepath.Join(t.TempDir(), "test home")
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	for _, e := range os.Environ() {
		key, _, _ := strings.Cut(e, "=")
		if strings.HasPrefix(key, "OKA_") {
			t.Setenv(key, "")
			if err := os.Unsetenv(key); err != nil {
				t.Fatal(err)
			}
		}
	}
	t.Chdir(t.TempDir())
	dir := filepath.Join(home, ".oka")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeConfig(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestConfigLocationPriority(t *testing.T) {
	dir := configHome(t)
	check := func(path, bind, data string) {
		t.Helper()
		got, err := Load(path)
		if err != nil {
			t.Fatal(err)
		}
		if got.Bind != bind || got.DataDir != data {
			t.Fatalf("got bind %q data %q, expected %q %q", got.Bind, got.DataDir, bind, data)
		}
	}
	check("", DefaultBind, DefaultDataDir)
	writeConfig(t, "config.toml", `bind = "legacy"`)
	check("", "legacy", DefaultDataDir)
	writeConfig(t, filepath.Join(dir, "config.toml"), `bind = "home"`)
	check("", "home", filepath.Join(dir, "data"))
	check("~/.oka/config.toml", "home", filepath.Join(dir, "data"))
	writeConfig(t, filepath.Join(dir, "custom.toml"), `bind = "env"`)
	t.Setenv("OKA_CONFIG", "~/.oka/custom.toml")
	check("", "env", DefaultDataDir)
	check("config.toml", "legacy", DefaultDataDir)
	t.Setenv("OKA_CONFIG", "missing.toml")
	if _, err := Load(""); err == nil {
		t.Fatal("missing explicitly selected file fell back to another config")
	}
}

func TestHomeConfigStableAcrossWorkingDirectories(t *testing.T) {
	dir := configHome(t)
	writeConfig(t, filepath.Join(dir, "config.toml"), `
mode = "server"
data_dir = "./instance"
static_dir = "static"
[owner]
username = "team"
password = "fixture-only"
`)
	for _, file := range []string{"", filepath.Join(dir, "config.toml")} {
		t.Chdir(t.TempDir())
		c, err := Load(file)
		if err != nil {
			t.Fatal(err)
		}
		if c.DataDir != filepath.Join(dir, "instance") || c.StaticDir != filepath.Join(dir, "static") ||
			c.Mode != "server" || c.Owner == nil || c.Owner.Username != "team" {
			t.Fatal("unexpected home configuration after changing working directory")
		}
	}
	t.Setenv("OKA_DATA_DIR", "~/.oka/from-env")
	t.Setenv("OKA_STATIC_DIR", "web/dist")
	c, err := Load("")
	if err != nil || c.DataDir != filepath.Join(dir, "from-env") || c.StaticDir != "web/dist" {
		t.Fatalf("environment overrides lost: %v", err)
	}
}

func TestInvalidHomeConfigDoesNotFallBack(t *testing.T) {
	dir := configHome(t)
	writeConfig(t, "config.toml", `mode = "local"`)
	writeConfig(t, filepath.Join(dir, "config.toml"), "broken = [")
	if _, err := Load(""); err == nil || !strings.Contains(err.Error(), dir) {
		t.Fatal("invalid config should report the selected path")
	}
}
