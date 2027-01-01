package automation

import (
	"sync"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

const DefaultBusyQueueTTL = 30 * time.Minute

type busyQueueEntry struct {
	wsID       string
	threadID   string
	scheduleID string
	schedule   protocol.Schedule
	enqueuedAt int64
	expiresAt  int64
}

// BusyQueue buffers due scheduled prompts while a target thread is busy,
// applying latest-wins deduplication keyed by (wsID, threadID, scheduleID)
// with a 30-minute TTL.
type BusyQueue struct {
	mu      sync.Mutex
	ttl     time.Duration
	nowFn   func() int64
	entries map[string]busyQueueEntry
	order   []string
}

func NewBusyQueue() *BusyQueue {
	return &BusyQueue{
		ttl:     DefaultBusyQueueTTL,
		nowFn:   func() int64 { return time.Now().UnixMilli() },
		entries: make(map[string]busyQueueEntry),
	}
}

func busyKey(wsID, threadID, scheduleID string) string {
	return wsID + "\x00" + threadID + "\x00" + scheduleID
}

func (q *BusyQueue) pruneLocked(nowMs int64) {
	if len(q.entries) == 0 {
		q.order = nil
		return
	}
	kept := q.order[:0]
	for _, k := range q.order {
		ent, ok := q.entries[k]
		if !ok {
			continue
		}
		if ent.expiresAt <= nowMs {
			delete(q.entries, k)
			continue
		}
		kept = append(kept, k)
	}
	q.order = kept
}

func (q *BusyQueue) Enqueue(wsID, threadID string, s protocol.Schedule) {
	if q == nil {
		return
	}
	nowMs := q.nowFn()
	k := busyKey(wsID, threadID, s.ID)
	q.mu.Lock()
	defer q.mu.Unlock()
	q.pruneLocked(nowMs)
	_, exists := q.entries[k]
	q.entries[k] = busyQueueEntry{
		wsID:       wsID,
		threadID:   threadID,
		scheduleID: s.ID,
		schedule:   s,
		enqueuedAt: nowMs,
		expiresAt:  nowMs + q.ttl.Milliseconds(),
	}
	if !exists {
		q.order = append(q.order, k)
	}
}

func (q *BusyQueue) Drain(wsID, threadID string) []protocol.Schedule {
	if q == nil {
		return nil
	}
	nowMs := q.nowFn()
	q.mu.Lock()
	defer q.mu.Unlock()
	q.pruneLocked(nowMs)
	var out []protocol.Schedule
	kept := q.order[:0]
	for _, k := range q.order {
		ent, ok := q.entries[k]
		if !ok {
			continue
		}
		if ent.wsID == wsID && ent.threadID == threadID {
			out = append(out, ent.schedule)
			delete(q.entries, k)
			continue
		}
		kept = append(kept, k)
	}
	q.order = kept
	return out
}

func (q *BusyQueue) Remove(wsID, scheduleID string) {
	if q == nil {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	kept := q.order[:0]
	for _, k := range q.order {
		ent, ok := q.entries[k]
		if !ok {
			continue
		}
		if ent.wsID == wsID && ent.scheduleID == scheduleID {
			delete(q.entries, k)
			continue
		}
		kept = append(kept, k)
	}
	q.order = kept
}

func (q *BusyQueue) Count(wsID string) int {
	if q == nil {
		return 0
	}
	nowMs := q.nowFn()
	q.mu.Lock()
	defer q.mu.Unlock()
	q.pruneLocked(nowMs)
	n := 0
	for _, ent := range q.entries {
		if ent.wsID == wsID {
			n++
		}
	}
	return n
}
