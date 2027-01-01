package store

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"strconv"
	"sync"
	"sync/atomic"
)

const (
	DefaultRingCap         = 512
	DefaultRingMaxBytes    = 2 * 1024 * 1024 // 2 MiB per workspace ring
	MaxEventLogRows        = 4096
	DefaultSubscriberQueue = 256
)

type SSEFrame struct {
	Seq  uint64
	Type string
	Data []byte // wire format: "id: N\nevent: oka\ndata: {...}\n\n"
}

// Subscriber receives SSE wire frames over ch without ever closing ch,
// preventing send-on-closed-channel panics under concurrent fanout/disconnect.
type Subscriber struct {
	mu      sync.Mutex
	closed  bool
	evicted atomic.Bool
	done    chan struct{}
	ch      chan []byte
	ring    *EventRing
}

func (s *Subscriber) C() <-chan []byte    { return s.ch }
func (s *Subscriber) Done() <-chan struct{} { return s.done }
func (s *Subscriber) WasEvicted() bool    { return s.evicted.Load() }

func (s *Subscriber) trySend(wire []byte) bool {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return false
	}
	select {
	case s.ch <- wire:
		s.mu.Unlock()
		return true
	default:
		// Slow subscriber: mark evicted and close done (never close ch!)
		s.closed = true
		s.evicted.Store(true)
		close(s.done)
		s.mu.Unlock()
		s.ring.removeSubscriber(s)
		return false
	}
}

func (s *Subscriber) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	close(s.done)
	s.mu.Unlock()
	s.ring.removeSubscriber(s)
}

type EventRing struct {
	pubMu      sync.Mutex // serializes SQLite commit + broadcast order strictly monotonically
	mu         sync.RWMutex
	seq        uint64
	cap        int
	maxBytes   int
	buf        []SSEFrame
	head       int
	count      int
	totalBytes int
	subs       map[*Subscriber]struct{}
}

func NewEventRing(initialSeq uint64, capacity int) *EventRing {
	if capacity <= 0 {
		capacity = DefaultRingCap
	}
	return &EventRing{
		seq:      initialSeq,
		cap:      capacity,
		maxBytes: DefaultRingMaxBytes,
		buf:      make([]SSEFrame, capacity),
		subs:     make(map[*Subscriber]struct{}),
	}
}

func (r *EventRing) LastSeq() uint64 {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.seq
}

func (r *EventRing) SubscriberCount() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.subs)
}

func (r *EventRing) Subscribe() *Subscriber {
	s := &Subscriber{
		ch:   make(chan []byte, DefaultSubscriberQueue),
		done: make(chan struct{}),
		ring: r,
	}
	r.mu.Lock()
	r.subs[s] = struct{}{}
	r.mu.Unlock()
	return s
}

func (r *EventRing) removeSubscriber(s *Subscriber) {
	r.mu.Lock()
	delete(r.subs, s)
	r.mu.Unlock()
}

func (r *EventRing) pushLocked(f SSEFrame) {
	for r.count > 0 && (r.count >= r.cap || (r.maxBytes > 0 && r.totalBytes+len(f.Data) > r.maxBytes)) {
		old := r.buf[r.head]
		r.buf[r.head] = SSEFrame{}
		r.totalBytes -= len(old.Data)
		r.head = (r.head + 1) % r.cap
		r.count--
	}
	idx := (r.head + r.count) % r.cap
	r.buf[idx] = f
	r.count++
	r.totalBytes += len(f.Data)
}

func formatDurableWire(seq uint64, rawJSON []byte) []byte {
	var b bytes.Buffer
	b.Grow(len(rawJSON) + 36)
	b.WriteString("id: ")
	b.WriteString(strconv.FormatUint(seq, 10))
	b.WriteString("\nevent: oka\ndata: ")
	b.Write(rawJSON)
	b.WriteString("\n\n")
	return b.Bytes()
}

// PublishDurable commits event_log + MetaEventSeq inside a single BEGIN IMMEDIATE
// SQLite transaction (and trims old log rows to MaxEventLogRows), and only after
// commit succeeds updates the circular buffer and fans out monotonically.
func (r *EventRing) PublishDurable(db *sql.DB, eventType string, payload any) (uint64, error) {
	env := map[string]any{"type": eventType, "payload": payload}
	raw, err := json.Marshal(env)
	if err != nil {
		return 0, err
	}

	r.pubMu.Lock()
	defer r.pubMu.Unlock()

	r.mu.RLock()
	nextSeq := r.seq + 1
	r.mu.RUnlock()

	if db != nil {
		conn, err := db.Conn(context.Background())
		if err != nil {
			return 0, err
		}
		defer conn.Close()
		if _, err := conn.ExecContext(context.Background(), `BEGIN IMMEDIATE`); err != nil {
			return 0, err
		}
		committed := false
		defer func() {
			if !committed {
				_, _ = conn.ExecContext(context.Background(), `ROLLBACK`)
			}
		}()
		rawStr := string(raw)
		if _, err := conn.ExecContext(context.Background(),
			`INSERT INTO event_log (seq, event_type, payload, created_at) VALUES (?, ?, ?, ?)`,
			nextSeq, eventType, rawStr, NowMs(),
		); err != nil {
			return 0, err
		}
		seqBytes, _ := json.Marshal(nextSeq)
		if _, err := conn.ExecContext(context.Background(),
			`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			MetaEventSeq, string(seqBytes),
		); err != nil {
			return 0, err
		}
		if nextSeq > MaxEventLogRows && nextSeq%64 == 0 {
			_, _ = conn.ExecContext(context.Background(), `DELETE FROM event_log WHERE seq <= ?`, nextSeq-MaxEventLogRows)
		}
		if _, err := conn.ExecContext(context.Background(), `COMMIT`); err != nil {
			return 0, err
		}
		committed = true
	}

	wire := formatDurableWire(nextSeq, raw)
	frame := SSEFrame{Seq: nextSeq, Type: eventType, Data: wire}

	r.mu.Lock()
	r.seq = nextSeq
	r.pushLocked(frame)
	subs := make([]*Subscriber, 0, len(r.subs))
	for s := range r.subs {
		subs = append(subs, s)
	}
	r.mu.Unlock()

	for _, s := range subs {
		s.trySend(wire)
	}
	return nextSeq, nil
}

// PublishEphemeral broadcasts transient stream_delta/usage updates without
// touching SQLite or consuming durable ring slots.
func (r *EventRing) PublishEphemeral(eventType string, payload any) {
	env := map[string]any{"type": eventType, "payload": payload}
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	var b bytes.Buffer
	b.Grow(len(raw) + 24)
	b.WriteString("event: oka\ndata: ")
	b.Write(raw)
	b.WriteString("\n\n")
	wire := b.Bytes()

	r.mu.RLock()
	subs := make([]*Subscriber, 0, len(r.subs))
	for s := range r.subs {
		subs = append(subs, s)
	}
	r.mu.RUnlock()
	for _, s := range subs {
		s.trySend(wire)
	}
}

// ReplayAfter returns durable frames with seq > afterSeq from memory ring,
// falling back to SQLite event_log if older than the ring buffer, or returning
// resyncRequired=true when afterSeq is in the future or evicted from both.
func (r *EventRing) ReplayAfter(db *sql.DB, afterSeq uint64) (frames [][]byte, resyncRequired bool) {
	if afterSeq == 0 {
		return nil, false
	}
	r.mu.RLock()
	curSeq := r.seq
	if afterSeq > curSeq {
		r.mu.RUnlock()
		return nil, true
	}
	if afterSeq == curSeq {
		r.mu.RUnlock()
		return nil, false
	}
	if r.count > 0 {
		oldest := r.buf[r.head].Seq
		if oldest <= 1 || afterSeq >= oldest-1 {
			out := make([][]byte, 0, r.count)
			for i := 0; i < r.count; i++ {
				f := r.buf[(r.head+i)%r.cap]
				if f.Seq > afterSeq {
					out = append(out, f.Data)
				}
			}
			r.mu.RUnlock()
			return out, false
		}
	}
	r.mu.RUnlock()

	if db == nil {
		return nil, true
	}
	rows, err := db.Query(`SELECT seq, payload FROM event_log WHERE seq > ? ORDER BY seq ASC`, afterSeq)
	if err != nil {
		return nil, true
	}
	defer rows.Close()
	var out [][]byte
	var prev uint64
	for rows.Next() {
		var seq uint64
		var payload string
		if err := rows.Scan(&seq, &payload); err != nil {
			return nil, true
		}
		if prev == 0 {
			if seq > afterSeq+1 {
				return nil, true // gap evicted from event_log too
			}
		} else if seq > prev+1 {
			return nil, true // internal gap
		}
		prev = seq
		out = append(out, formatDurableWire(seq, []byte(payload)))
	}
	if rows.Err() != nil || len(out) == 0 {
		return nil, true
	}
	return out, false
}

// ParseFrameSeq extracts the integer seq from a durable SSE frame ("id: N\n...").
func ParseFrameSeq(wire []byte) uint64 {
	if !bytes.HasPrefix(wire, []byte("id: ")) {
		return 0
	}
	rest := wire[4:]
	nl := bytes.IndexByte(rest, '\n')
	if nl <= 0 {
		return 0
	}
	v, _ := strconv.ParseUint(string(rest[:nl]), 10, 64)
	return v
}

type EventRingHub struct {
	mu    sync.RWMutex
	rings map[string]*EventRing
}

func NewEventRingHub() *EventRingHub {
	return &EventRingHub{rings: make(map[string]*EventRing)}
}

func (h *EventRingHub) GetOrCreate(wsID string, initialSeq uint64) *EventRing {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r, ok := h.rings[wsID]; ok {
		return r
	}
	r := NewEventRing(initialSeq, DefaultRingCap)
	h.rings[wsID] = r
	return r
}

func (h *EventRingHub) RemoveIfNoSubscribers(wsID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.rings[wsID]
	if !ok {
		return false
	}
	if r.SubscriberCount() > 0 {
		return false
	}
	delete(h.rings, wsID)
	return true
}

func (h *EventRingHub) RingCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.rings)
}
