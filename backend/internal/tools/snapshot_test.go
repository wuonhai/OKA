package tools

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func TestWorkspaceAutoSnapshotAndRealRestore(t *testing.T) {
	key := vault.DeriveKey([]byte("snap-test-master-secret-32bytes!"), "vault")
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), key, nil, nil, protocol.ModelRoutingConfig{}.Normalized())
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}

	// 1) Modify existing file -> restore brings back exact prior bytes
	existing := filepath.Join(tn.Dir, "report.txt")
	if err := os.WriteFile(existing, []byte("original v1 content"), 0o644); err != nil {
		t.Fatal(err)
	}
	snapMod, err := CreatePreWriteSnapshot(tn.DB, tn.Dir, "report.txt", "before edit")
	if err != nil || snapMod == "" {
		t.Fatalf("CreatePreWriteSnapshot(existing) failed: %q err=%v", snapMod, err)
	}
	if err := os.WriteFile(existing, []byte("corrupted v2 content"), 0o644); err != nil {
		t.Fatal(err)
	}
	restored, err := RestoreSnapshot(tn.DB, tn.Dir, snapMod)
	if err != nil || restored != 1 {
		t.Fatalf("RestoreSnapshot(existing) failed: restored=%d err=%v", restored, err)
	}
	got, err := os.ReadFile(existing)
	if err != nil || string(got) != "original v1 content" {
		t.Fatalf("expected original content restored, got %q err=%v", string(got), err)
	}

	// 2) Create new file -> restore removes newly created file
	snapNew, err := CreatePreWriteSnapshot(tn.DB, tn.Dir, "sub/newfile.txt", "before create")
	if err != nil || snapNew == "" {
		t.Fatalf("CreatePreWriteSnapshot(new) failed: %q err=%v", snapNew, err)
	}
	created := filepath.Join(tn.Dir, "sub", "newfile.txt")
	_ = os.MkdirAll(filepath.Dir(created), 0o755)
	if err := os.WriteFile(created, []byte("new bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	restoredNew, err := RestoreSnapshot(tn.DB, tn.Dir, snapNew)
	if err != nil || restoredNew != 1 {
		t.Fatalf("RestoreSnapshot(new) failed: restored=%d err=%v", restoredNew, err)
	}
	if _, err := os.Stat(created); !os.IsNotExist(err) {
		t.Fatalf("expected newly created file deleted on restore, statErr=%v", err)
	}
}
