package governor

import (
	"context"
	"testing"
	"time"
)

func TestWaitingAdmissionAndCancellation(t *testing.T) {
	ws := NewWorkerSlots(1)
	if !ws.AcquireHuman() || !ws.AcquireHuman() || ws.AcquireAuto() {
		t.Fatal("background exceeded total cap")
	}
	ws.ReleaseHuman()
	if !ws.AcquireAuto() {
		t.Fatal("free slot unavailable")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	blocked := make(chan error, 1)
	human := make(chan error, 1)
	go func() { blocked <- ws.Wait(ctx, true) }()
	go func() { human <- ws.Wait(ctx, false) }()
	ws.ReleaseHuman()
	if err := <-human; err != nil {
		t.Fatal(err)
	}
	cancel()
	if err := <-blocked; err == nil {
		t.Fatal("canceled background job admitted")
	}
	ws.ReleaseAuto()
	ws.ReleaseHuman()
	if a, h, _, _ := ws.Snapshot(); a+h != 0 {
		t.Fatalf("slot leaked: %d %d", a, h)
	}
}

// Replay one deterministic arrival trace against the real admission primitive.
// Tick = 100 ms. Work durations are inputs, not model or network measurements.
func TestOfficeSchedulingReplay(t *testing.T) {
	type work struct {
		at, duration   int
		auto, decision bool
	}
	for _, policy := range []string{"fifo", "reserved", "reserved+park"} {
		slots := NewWorkerSlots(4)
		var pending []work
		running := map[int][]work{}
		wait, peak, done, last := 0, 0, 0, 0
		for tick := 0; tick < 200; tick++ {
			for _, j := range running[tick] {
				if j.auto {
					slots.ReleaseAuto()
				} else {
					slots.ReleaseHuman()
				}
				if j.decision && policy == "reserved+park" {
					j.at = tick + 25
					j.duration = 3
					j.decision = false
					pending = append(pending, j)
				} else {
					done++
					last = tick
				}
			}
			if tick == 0 {
				for i := 0; i < 12; i++ {
					pending = append(pending, work{0, 5, true, i < 3})
				}
			}
			if tick == 1 || tick == 4 || tick == 8 {
				pending = append(pending, work{tick, 2, false, false})
			}
			kept := pending[:0]
			for _, j := range pending {
				if j.at > tick {
					kept = append(kept, j)
					continue
				}
				auto := j.auto && policy != "fifo"
				ok := false
				if auto {
					ok = slots.AcquireAuto()
				} else {
					ok = slots.AcquireHuman()
				}
				if !ok {
					kept = append(kept, j)
					continue
				}
				if !j.auto {
					wait += tick - j.at
				}
				j.auto = auto
				end := tick + j.duration
				if j.decision && policy != "reserved+park" {
					end += 28
				}
				running[end] = append(running[end], j)
				a, h, _, _ := slots.Snapshot()
				peak = max(peak, a+h)
			}
			pending = kept
		}
		if done != 15 || peak > 5 || policy != "fifo" && wait != 0 {
			t.Fatalf("bad replay %s done=%d wait=%d peak=%d", policy, done, wait, peak)
		}
		t.Logf("%s: 15 tasks, human total wait %dms, last completion %dms, peak %d", policy, 100*wait, 100*last, peak)
	}
}
