// Command oka-server starts the OKA v2 pure-Go backend serving REST APIs,
// SSE real-time events, background AlwaysOn schedules, idle workspace eviction,
// and static React/Vite/Tailwind frontend assets.
package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"runtime/debug"
	"syscall"
	"time"

	"github.com/wuonhai/oka/internal/auth"
	"github.com/wuonhai/oka/internal/automation"
	"github.com/wuonhai/oka/internal/config"
	"github.com/wuonhai/oka/internal/httpapi"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func main() {
	if os.Getenv("GOMAXPROCS") == "" {
		runtime.GOMAXPROCS(2)
	}
	var (
		flagConfig    = flag.String("config", "", "config file (default ~/.oka/config.toml)")
		flagBind      = flag.String("bind", "", "listen address (overrides OKA_BIND)")
		flagMode      = flag.String("mode", "", "local or server (overrides OKA_MODE)")
		flagDataDir   = flag.String("data-dir", "", "data directory (overrides OKA_DATA_DIR)")
		flagStaticDir = flag.String("static-dir", "", "static frontend dist dir (overrides OKA_STATIC_DIR)")
		flagDebug     = flag.Bool("debug", false, "enable debug mode (faux model & channel mock)")
		flagRelease   = flag.Bool("release", false, "force release mode (disables debug/faux/mock)")
	)
	flag.Parse()

	cfg, err := config.Load(*flagConfig)
	if err != nil {
		log.Fatalf("config load failed: %v", err)
	}
	explicitDebug := false
	explicitRelease := false
	flag.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "debug":
			explicitDebug = true
		case "release":
			explicitRelease = true
		}
	})
	if explicitDebug {
		cfg.Debug = *flagDebug
	}
	if explicitRelease && *flagRelease {
		cfg.Debug = false
	}
	if *flagBind != "" {
		cfg.Bind = *flagBind
	}
	if *flagMode != "" {
		cfg.Mode = protocol.ServerMode(*flagMode)
	}
	if *flagDataDir != "" {
		cfg.DataDir, err = config.ExpandHome(*flagDataDir)
		if err != nil {
			log.Fatalf("resolve data directory: %v", err)
		}
	}
	if *flagStaticDir != "" {
		cfg.StaticDir, err = config.ExpandHome(*flagStaticDir)
		if err != nil {
			log.Fatalf("resolve static directory: %v", err)
		}
	}
	staticDir := config.ResolveStaticDir(cfg.StaticDir)

	masterSecret := []byte(cfg.EmbedSecret)
	if len(masterSecret) == 0 {
		persisted, err := vault.LoadOrCreateMasterKey(cfg.DataDir)
		if err != nil {
			log.Fatalf("load or create master key failed: %v", err)
		}
		masterSecret = persisted
		cfg.EmbedSecret = string(masterSecret)
	}

	sigCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	appCtx, cancelApp := context.WithCancel(context.Background())

	var accStore auth.AccountStore
	if cfg.Mode == protocol.ServerModeServer || cfg.AccountDBURL != "" {
		accStore, err = auth.OpenAccountStore(appCtx, cfg.DataDir, cfg.AccountDBURL)
		if err != nil {
			log.Fatalf("open account store failed: %v", err)
		}
		if cfg.Owner != nil {
			if _, err := accStore.SyncPresetOwner(appCtx, cfg.Owner.Username, cfg.Owner.Password, store.NowMs()); err != nil {
				_ = accStore.Close()
				log.Fatalf("sync preset owner failed: %v", err)
			}
		}
	}

	provs, keys := cfg.ToProtocolProvidersAndKeys()
	routing := cfg.EffectiveRouting(provs)
	vaultKey := vault.DeriveKey(masterSecret, "vault")
	pool, err := store.NewPool(cfg.Mode, cfg.DataDir, vaultKey, provs, keys, routing)
	if err != nil {
		if accStore != nil {
			_ = accStore.Close()
		}
		log.Fatalf("init workspace pool failed: %v", err)
	}

	signer := auth.NewTokenSigner(masterSecret)
	api := httpapi.NewServer(cfg, pool, accStore, signer, staticDir)
	for _, wsID := range pool.ListWorkspaceIDs() {
		if tn, rel, err := pool.Acquire(wsID); err == nil {
			if n, rerr := api.Agent.RecoverTenant(appCtx, tn); rerr == nil && n > 0 {
				log.Printf("recovered %d interrupted task(s) in workspace %s", n, wsID)
			}
			rel()
		}
	}
	if n := pool.HydrateScheduleWakeups(); n > 0 {
		log.Printf("hydrated %d workspace AlwaysOn schedule wakeup(s)", n)
	}
	api.Channels.RestoreWorkers(appCtx, pool)

	// Background AlwaysOn scheduler, idle workspace evictor & expired session pruner
	bgDone := make(chan struct{})
	go func() {
		defer close(bgDone)
		schedTick := time.NewTicker(15 * time.Second)
		evictTick := time.NewTicker(60 * time.Second)
		pruneTick := time.NewTicker(10 * time.Minute)
		defer schedTick.Stop()
		defer evictTick.Stop()
		defer pruneTick.Stop()
		for {
			select {
			case <-appCtx.Done():
				return
			case <-schedTick.C:
				automation.TickDueSchedules(appCtx, pool, store.NowMs(), api.DispatchScheduledTask)
			case <-evictTick.C:
				if pool.EvictIdle(store.NowMs(), 10*60*1000) > 0 {
					debug.FreeOSMemory()
				}
			case <-pruneTick.C:
				if accStore != nil {
					_, _ = accStore.PruneExpiredSessions(appCtx, store.NowMs())
				}
			}
		}
	}()

	srv := &http.Server{
		Addr:              cfg.Bind,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	log.Printf("oka-server v%s listening on http://%s (%s, static=%q)", httpapi.Version, cfg.Bind, cfg.RedactedString(), staticDir)

	shutDone := make(chan struct{})
	go func() {
		defer close(shutDone)
		<-sigCtx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		cancelApp()
		api.Channels.Shutdown()
		<-bgDone
		pool.CloseAll()
		if accStore != nil {
			_ = accStore.Close()
		}
		log.Fatalf("server error: %v", err)
	}
	// Graceful drain sequence: wait HTTP shutdown -> cancel bg -> stop channels -> drain agent turns -> drain activeOps -> close DBs
	<-shutDone
	cancelApp()
	api.Channels.Shutdown()
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), 5*time.Second)
	api.Agent.Shutdown(drainCtx)
	cancelDrain()
	<-bgDone
	pool.WaitActiveOps(5 * time.Second)
	pool.CloseAll()
	if accStore != nil {
		_ = accStore.Close()
	}
}
