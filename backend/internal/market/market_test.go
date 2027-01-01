package market

import (
	"testing"

	"github.com/wuonhai/oka/internal/extensions"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func TestMarket368EntriesAndInstall(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("mkt-test-secret-32-bytes-minimum"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	cat := Catalog(tn, "", "", false, false)
	if cat.Total != 368 {
		t.Fatalf("expected 368 market entries, got %d", cat.Total)
	}
	res, err := Install(tn, protocol.MarketInstallRequest{ID: "notion", Fields: map[string]string{"api_key": "ntn_secret_test"}})
	if err != nil || !res.OK || !res.Connector.Connected {
		t.Fatalf("install failed: %+v err=%v", res, err)
	}
	if _, ok := extensions.GetConnector(tn, "notion"); !ok {
		t.Fatal("expected notion installed")
	}
}
