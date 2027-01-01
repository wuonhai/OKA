package store

import (
	"testing"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/vault"
)

func TestPoolLazyLoadSingleflightAndServerModelsPropagation(t *testing.T) {
	dir := t.TempDir()
	key := vault.DeriveKey([]byte("master-secret-32-bytes-minimum!!"), "vault")
	startup := []protocol.ModelProviderConfig{
		{ID: "faux", Name: "Faux", API: "faux", HasKey: true, Enabled: true, Models: []protocol.ModelOption{{ID: "faux-1", Label: "Faux", ContextWindow: 8000}}},
	}
	routing := protocol.ModelRoutingConfig{Primary: protocol.ModelRef{ProviderID: "faux", ModelID: "faux-1"}}.Normalized()
	pool, err := NewPool(protocol.ServerModeServer, dir, key, startup, nil, routing)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()

	t1, err := pool.Open("ws_alpha")
	if err != nil {
		t.Fatal(err)
	}
	t2, err := pool.Open("ws_beta")
	if err != nil {
		t.Fatal(err)
	}
	secret := "sk-shared-server-secret"
	_, err = pool.UpsertProvider(t1, protocol.UpsertProviderRequest{
		ID: "srv-llm", Name: "Server LLM", API: "openai-completions", BaseURL: "https://api.example.com/v1",
		APIKey: &secret, Models: []protocol.ModelOption{{ID: "m1", Label: "M1", ContextWindow: 128000}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Live propagated to t2!
	snap := t2.SnapshotModelState()
	if snap.ProviderKeys["srv-llm"] != secret {
		t.Fatal("expected server model key propagated live to ws_beta")
	}

	// Idle eviction
	if n := pool.EvictIdle(NowMs()+60_000, 1000); n != 2 {
		t.Fatalf("expected 2 evicted, got %d", n)
	}

	// Cold restart persists encrypted server_models.db
	pool.CloseAll()
	pool2, err := NewPool(protocol.ServerModeServer, dir, key, startup, nil, routing)
	if err != nil {
		t.Fatal(err)
	}
	defer pool2.CloseAll()
	if pool2.CurrentServerModels().ProviderKeys["srv-llm"] != secret {
		t.Fatal("expected server_models.db persistence after restart")
	}
}

func TestEventRingMonotonicReplayAndEphemeral(t *testing.T) {
	ring := NewEventRing(0, 4)
	sub := ring.Subscribe()
	defer sub.Close()

	// Ephemeral must not increment seq or consume ring slots
	ring.PublishEphemeral("stream_delta", map[string]any{"delta": "hi"})
	if ring.LastSeq() != 0 {
		t.Fatal("ephemeral bumped seq")
	}
	<-sub.C()

	for i := 1; i <= 6; i++ {
		seq, err := ring.PublishDurable(nil, "message.upsert", map[string]any{"n": i})
		if err != nil || seq != uint64(i) {
			t.Fatalf("expected seq %d, got %d err=%v", i, seq, err)
		}
	}
	frames, resync := ring.ReplayAfter(nil, 3)
	if resync || len(frames) != 3 {
		t.Fatalf("expected 3 replayed frames, got len=%d resync=%v", len(frames), resync)
	}
	_, resync = ring.ReplayAfter(nil, 1)
	if !resync {
		t.Fatal("expected resync_required for evicted cursor")
	}
}

func TestMergeModelStateStripsLegacyFauxInRelease(t *testing.T) {
	legacyFaux := protocol.ModelProviderConfig{ID: "faux", Name: "Faux Local", API: "faux", HasKey: true, Enabled: true}
	fauxRouting := protocol.ModelRoutingConfig{Primary: protocol.ModelRef{ProviderID: "faux", ModelID: "faux-1"}}
	st := MergeModelState(nil, nil, protocol.ModelRoutingConfig{}, []protocol.ModelProviderConfig{legacyFaux}, nil, &fauxRouting, nil)
	if len(st.Providers) != 0 {
		t.Fatalf("expected legacy faux stripped in release mode, got %+v", st.Providers)
	}
	if st.Routing.Primary.ProviderID != "" {
		t.Fatalf("expected faux primary routing cleared in release mode, got %+v", st.Routing)
	}
}
