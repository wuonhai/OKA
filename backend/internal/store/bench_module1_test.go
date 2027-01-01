package store

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/vault"
)

func BenchmarkSQLitePublishDurable_Throughput(b *testing.B) {
	b.Run("serial", func(b *testing.B) {
		dir := b.TempDir()
		dbPath := filepath.Join(dir, "serial.sqlite")
		db, err := OpenSQLite(dbPath)
		if err != nil {
			b.Fatal(err)
		}
		defer db.Close()
		ring := NewEventRing(0, DefaultRingCap)
		payload := map[string]any{"msg": "hello world", "seq": 1}

		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := ring.PublishDurable(db, "message.upsert", payload); err != nil {
				b.Fatal(err)
			}
		}
		b.StopTimer()
		dbSz, _ := os.Stat(dbPath)
		walSz, _ := os.Stat(dbPath + "-wal")
		var totalBytes int64
		if dbSz != nil {
			totalBytes += dbSz.Size()
		}
		if walSz != nil {
			totalBytes += walSz.Size()
		}
		b.ReportMetric(float64(totalBytes)/1024.0, "db+wal_KB")
		b.ReportMetric(float64(b.N)/b.Elapsed().Seconds(), "ops/s")
	})

	b.Run("concurrent_8", func(b *testing.B) {
		dir := b.TempDir()
		dbPath := filepath.Join(dir, "conc8.sqlite")
		db, err := OpenSQLite(dbPath)
		if err != nil {
			b.Fatal(err)
		}
		defer db.Close()
		ring := NewEventRing(0, DefaultRingCap)
		payload := map[string]any{"msg": "concurrent payload"}

		b.ReportAllocs()
		b.ResetTimer()
		b.SetParallelism(8)
		var ops atomic.Int64
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				if _, err := ring.PublishDurable(db, "message.upsert", payload); err != nil {
					b.Error(err)
					return
				}
				ops.Add(1)
			}
		})
		b.StopTimer()
		dbSz, _ := os.Stat(dbPath)
		walSz, _ := os.Stat(dbPath + "-wal")
		var totalBytes int64
		if dbSz != nil {
			totalBytes += dbSz.Size()
		}
		if walSz != nil {
			totalBytes += walSz.Size()
		}
		b.ReportMetric(float64(totalBytes)/1024.0, "db+wal_KB")
		b.ReportMetric(float64(ops.Load())/b.Elapsed().Seconds(), "ops/s")
	})
}

func BenchmarkSQLiteWAL_ReadWriteContention(b *testing.B) {
	for _, readers := range []int{1, 8, 32} {
		b.Run(fmt.Sprintf("readers_%d", readers), func(b *testing.B) {
			dir := b.TempDir()
			dbPath := filepath.Join(dir, "wal.sqlite")
			wdb, err := OpenSQLite(dbPath)
			if err != nil {
				b.Fatal(err)
			}
			defer wdb.Close()
			rdb, err := OpenSQLiteReadOnly(dbPath)
			if err != nil {
				b.Fatal(err)
			}
			defer rdb.Close()
			_, _ = wdb.Exec(`INSERT OR IGNORE INTO threads (id, title, pinned, archived, updated_at) VALUES ('main', '主聊天', 0, 0, 1)`)

			stop := make(chan struct{})
			var wg sync.WaitGroup
			var readOps atomic.Int64
			for i := 0; i < readers; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for {
						select {
						case <-stop:
							return
						default:
							var title string
							if err := rdb.QueryRow(`SELECT title FROM threads WHERE id = 'main'`).Scan(&title); err == nil {
								readOps.Add(1)
							}
						}
					}
				}()
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := wdb.Exec(`UPDATE threads SET updated_at = ? WHERE id = 'main'`, i); err != nil {
					b.Fatal(err)
				}
			}
			b.StopTimer()
			close(stop)
			wg.Wait()
			b.ReportMetric(float64(readOps.Load())/b.Elapsed().Seconds(), "reads/s")
			b.ReportMetric(float64(b.N)/b.Elapsed().Seconds(), "writes/s")
		})
	}
}

func BenchmarkSSEFanout_128Subs_2000Frames(b *testing.B) {
	b.ReportAllocs()
	for iter := 0; iter < b.N; iter++ {
		ring := NewEventRing(0, DefaultRingCap)
		const numSubs = 128
		const numFrames = 2000
		var wg sync.WaitGroup
		var delivered atomic.Int64
		subs := make([]*Subscriber, numSubs)
		for i := 0; i < numSubs; i++ {
			sub := ring.Subscribe()
			subs[i] = sub
			wg.Add(1)
			go func(s *Subscriber) {
				defer wg.Done()
				for {
					select {
					case <-s.Done():
						return
					case <-s.C():
						delivered.Add(1)
					}
				}
			}(sub)
		}
		payload := map[string]any{"k": "v"}
		start := time.Now()
		for i := 0; i < numFrames; i++ {
			_, _ = ring.PublishDurable(nil, "message.upsert", payload)
		}
		elapsed := time.Since(start)
		for _, s := range subs {
			s.Close()
		}
		wg.Wait()
		b.ReportMetric(float64(delivered.Load())/elapsed.Seconds(), "deliveries/s")
	}
}

func TestSSE_SlowConsumerDrop_GapAndRace(t *testing.T) {
	ring := NewEventRing(0, 64)
	var wg sync.WaitGroup

	// 64 fast consumers verifying monotonic seq
	for i := 0; i < 64; i++ {
		sub := ring.Subscribe()
		wg.Add(1)
		go func(s *Subscriber) {
			defer wg.Done()
			defer s.Close()
			var prev uint64
			for {
				select {
				case <-s.Done():
					return
				case frame := <-s.C():
					seq := ParseFrameSeq(frame)
					if seq > 0 && seq <= prev {
						t.Errorf("non-monotonic seq: got %d after %d", seq, prev)
					}
					if seq > prev {
						prev = seq
					}
				}
			}
		}(sub)
	}

	// 32 blocked slow consumers (must be evicted cleanly with WasEvicted()==true, zero panic!)
	slowSubs := make([]*Subscriber, 32)
	for i := 0; i < 32; i++ {
		slowSubs[i] = ring.Subscribe()
	}

	// 32 churning consumers connecting/disconnecting rapidly
	doneChurn := make(chan struct{})
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-doneChurn:
					return
				default:
					s := ring.Subscribe()
					time.Sleep(100 * time.Microsecond)
					s.Close()
				}
			}
		}()
	}

	// 8 concurrent publishers emitting 100 durable frames each (800 total)
	var pubWG sync.WaitGroup
	for p := 0; p < 8; p++ {
		pubWG.Add(1)
		go func(id int) {
			defer pubWG.Done()
			for k := 0; k < 100; k++ {
				if _, err := ring.PublishDurable(nil, "message.upsert", map[string]any{"p": id, "k": k}); err != nil {
					t.Errorf("publish failed: %v", err)
				}
			}
		}(p)
	}
	pubWG.Wait()
	close(doneChurn)

	evictedCount := 0
	for _, s := range slowSubs {
		if s.WasEvicted() {
			evictedCount++
		}
		s.Close()
	}
	if evictedCount != 32 {
		t.Fatalf("expected all 32 slow consumers evicted cleanly, got %d", evictedCount)
	}
	if ring.LastSeq() != 800 {
		t.Fatalf("expected LastSeq=800, got %d", ring.LastSeq())
	}
	if _, resync := ring.ReplayAfter(nil, 10); !resync {
		t.Fatal("expected resync_required for evicted cursor")
	}
	if _, resync := ring.ReplayAfter(nil, 999); !resync {
		t.Fatal("expected resync_required for future cursor")
	}
}

func TestSSE_RestartReplayFromEventLog(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "restart.sqlite")
	db, err := OpenSQLite(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	// Publish 10 durable events into ring with small in-memory cap=4
	ring1 := NewEventRing(0, 4)
	for i := 1; i <= 10; i++ {
		if _, err := ring1.PublishDurable(db, "message.upsert", map[string]any{"n": i}); err != nil {
			t.Fatal(err)
		}
	}
	// Cursor=2 is evicted from memory ring (cap=4 keeps 7..10) but present in event_log
	frames, resync := ring1.ReplayAfter(db, 2)
	if resync || len(frames) != 8 {
		t.Fatalf("expected 8 frames replayed from SQLite event_log, got len=%d resync=%v", len(frames), resync)
	}

	// Simulate cold restart with lastSeq restored from MetaEventSeq
	var lastSeq uint64
	_, _ = GetMetaJSON(db, MetaEventSeq, &lastSeq)
	if lastSeq != 10 {
		t.Fatalf("expected persisted MetaEventSeq=10, got %d", lastSeq)
	}
	ring2 := NewEventRing(lastSeq, 4)
	frames2, resync2 := ring2.ReplayAfter(db, 5)
	if resync2 || len(frames2) != 5 {
		t.Fatalf("expected 5 frames replayed after restart, got len=%d resync=%v", len(frames2), resync2)
	}
	if _, resyncGap := ring2.ReplayAfter(db, 999); !resyncGap {
		t.Fatal("expected resync_required when afterSeq > r.seq")
	}
}

func BenchmarkHostPool_100Tenants_ColdOpen(b *testing.B) {
	key := vault.DeriveKey([]byte("bench-pool-secret-32-bytes-ok!!!"), "vault")
	b.ReportAllocs()
	for iter := 0; iter < b.N; iter++ {
		dir := b.TempDir()
		pool, err := NewPool(protocol.ServerModeLocal, dir, key, nil, nil, protocol.ModelRoutingConfig{})
		if err != nil {
			b.Fatal(err)
		}
		start := time.Now()
		for i := 0; i < 100; i++ {
			tn, release, err := pool.Acquire(fmt.Sprintf("ws_%03d", i))
			if err != nil {
				b.Fatal(err)
			}
			_ = tn.WorkspaceID
			release()
		}
		b.ReportMetric(float64(time.Since(start).Milliseconds()), "cold_100_ms")
		pool.CloseAll()
	}
}

func TestHostPool_EvictIdle_RSSRecovery(t *testing.T) {
	dir := t.TempDir()
	key := vault.DeriveKey([]byte("evict-rss-secret-32-bytes-ok!!!!"), "vault")
	pool, err := NewPool(protocol.ServerModeLocal, dir, key, nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()

	for i := 0; i < 100; i++ {
		tn, release, err := pool.Acquire(fmt.Sprintf("tenant_%03d", i))
		if err != nil {
			t.Fatal(err)
		}
		for k := 0; k < 512; k++ {
			_, _ = tn.Ring.PublishDurable(nil, "message.upsert", map[string]any{"t": i, "k": k, "pad": "0123456789abcdef"})
		}
		release()
	}
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)

	evicted := pool.EvictIdle(NowMs()+60_000, 1000)
	if evicted != 100 {
		t.Fatalf("expected 100 evicted, got %d", evicted)
	}
	if pool.LoadedCount() != 0 || pool.Hub.RingCount() != 0 {
		t.Fatalf("expected LoadedCount=0 and RingCount=0, got %d / %d", pool.LoadedCount(), pool.Hub.RingCount())
	}
	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	t.Logf("HeapAlloc before eviction=%d KB, after eviction=%d KB", before.HeapAlloc/1024, after.HeapAlloc/1024)
}

func TestHostPool_EvictIdle_InFlightSafety(t *testing.T) {
	dir := t.TempDir()
	key := vault.DeriveKey([]byte("inflight-secret-32-bytes-ok!!!!!"), "vault")
	pool, err := NewPool(protocol.ServerModeLocal, dir, key, nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()

	stop := make(chan struct{})
	var wg sync.WaitGroup
	var errCount atomic.Int64

	// Concurrent Acquire + Reader query + SSE subscribe
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					tn, release, err := pool.Acquire(fmt.Sprintf("ws_%d", id%4))
					if err != nil {
						errCount.Add(1)
						continue
					}
					sub := tn.Ring.Subscribe()
					var cnt int
					if err := tn.Reader().QueryRow(`SELECT COUNT(*) FROM threads`).Scan(&cnt); err != nil {
						errCount.Add(1)
					}
					sub.Close()
					release()
				}
			}
		}(i)
	}

	// Aggressive concurrent EvictIdle(now, 0)
	for k := 0; k < 50; k++ {
		pool.EvictIdle(NowMs()+1000, 0)
		time.Sleep(2 * time.Millisecond)
	}
	close(stop)
	wg.Wait()
	if errCount.Load() != 0 {
		t.Fatalf("expected 0 closed-DB/acquire errors under concurrent EvictIdle, got %d", errCount.Load())
	}
}
