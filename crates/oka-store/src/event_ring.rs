use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, RwLock,
    },
};

use bytes::Bytes;
use rustc_hash::FxHashMap;
use tokio::sync::Notify;

use crate::ids::WorkspaceId;

pub const DEFAULT_RING_MAX_ENTRIES: usize = 2048;
pub const DEFAULT_RING_MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct RingFrame {
    pub seq: u64,
    pub bytes: Bytes,
}

#[derive(Debug, Clone)]
pub enum ReplayResult {
    Frames(Vec<RingFrame>),
    GapDetected { oldest_seq: u64 },
}

struct RingInner {
    frames: VecDeque<RingFrame>,
    total_bytes: usize,
    latest_seq: u64,
    max_entries: usize,
    max_bytes: usize,
}

/// Zero-copy bounded ring buffer holding pre-encoded SSE `Bytes` frames.
pub struct EventRing {
    inner: Mutex<RingInner>,
    notify: Notify,
    subscribers: AtomicUsize,
}

impl EventRing {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(RingInner {
                frames: VecDeque::with_capacity(max_entries.min(256)),
                total_bytes: 0,
                latest_seq: 0,
                max_entries: max_entries.max(1),
                max_bytes: max_bytes.max(1),
            }),
            notify: Notify::new(),
            subscribers: AtomicUsize::new(0),
        }
    }

    pub fn publish(&self, seq: u64, bytes: Bytes) -> RingFrame {
        let frame = RingFrame { seq, bytes };
        {
            let mut g = self.inner.lock().expect("event ring lock");
            let frame_len = frame.bytes.len();
            g.total_bytes = g.total_bytes.saturating_add(frame_len);
            if seq > g.latest_seq {
                g.latest_seq = seq;
            }
            g.frames.push_back(frame.clone());
            while g.frames.len() > g.max_entries || (g.total_bytes > g.max_bytes && g.frames.len() > 1) {
                if let Some(evicted) = g.frames.pop_front() {
                    g.total_bytes = g.total_bytes.saturating_sub(evicted.bytes.len());
                }
            }
        }
        self.notify.notify_waiters();
        frame
    }

    pub fn latest_seq(&self) -> u64 {
        self.inner.lock().expect("event ring lock").latest_seq
    }

    /// Replays all frames strictly newer than `after_seq`.
    /// Returns `GapDetected` if older frames were evicted before `after_seq + 1`.
    pub fn replay_after(&self, after_seq: u64) -> ReplayResult {
        let g = self.inner.lock().expect("event ring lock");
        let Some(oldest) = g.frames.front() else {
            return if after_seq >= g.latest_seq {
                ReplayResult::Frames(Vec::new())
            } else {
                ReplayResult::GapDetected {
                    oldest_seq: g.latest_seq + 1,
                }
            };
        };
        if after_seq + 1 < oldest.seq {
            return ReplayResult::GapDetected {
                oldest_seq: oldest.seq,
            };
        }
        let frames = g
            .frames
            .iter()
            .filter(|f| f.seq > after_seq)
            .cloned()
            .collect();
        ReplayResult::Frames(frames)
    }

    pub async fn notified(&self) {
        self.notify.notified().await;
    }

    pub fn add_subscriber(&self) -> usize {
        self.subscribers.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn remove_subscriber(&self) -> usize {
        let prev = self.subscribers.fetch_sub(1, Ordering::AcqRel);
        prev.saturating_sub(1)
    }

    pub fn subscriber_count(&self) -> usize {
        self.subscribers.load(Ordering::Acquire)
    }

    pub fn frame_count(&self) -> usize {
        self.inner.lock().expect("event ring lock").frames.len()
    }
}

impl Default for EventRing {
    fn default() -> Self {
        Self::new(DEFAULT_RING_MAX_ENTRIES, DEFAULT_RING_MAX_BYTES)
    }
}

/// Manages active per-workspace `EventRing` instances, automatically dropping
/// rings when their last subscriber detaches.
pub struct EventRingHub {
    rings: RwLock<FxHashMap<WorkspaceId, Arc<EventRing>>>,
    max_entries: usize,
    max_bytes: usize,
}

impl EventRingHub {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            rings: RwLock::new(FxHashMap::default()),
            max_entries,
            max_bytes,
        }
    }

    pub fn get(&self, ws: WorkspaceId) -> Option<Arc<EventRing>> {
        self.rings.read().expect("hub read lock").get(&ws).cloned()
    }

    pub fn get_or_create(&self, ws: WorkspaceId) -> Arc<EventRing> {
        if let Some(existing) = self.get(ws) {
            return existing;
        }
        let mut g = self.rings.write().expect("hub write lock");
        g.entry(ws)
            .or_insert_with(|| Arc::new(EventRing::new(self.max_entries, self.max_bytes)))
            .clone()
    }

    pub fn subscribe(&self, ws: WorkspaceId) -> RingSubscription {
        let ring = self.get_or_create(ws);
        ring.add_subscriber();
        RingSubscription { ws, ring, hub: None }
    }

    pub fn subscribe_managed(self: &Arc<Self>, ws: WorkspaceId) -> RingSubscription {
        let ring = self.get_or_create(ws);
        ring.add_subscriber();
        RingSubscription {
            ws,
            ring,
            hub: Some(Arc::clone(self)),
        }
    }

    pub fn release_if_empty(&self, ws: WorkspaceId) {
        let mut g = self.rings.write().expect("hub write lock");
        if let Some(ring) = g.get(&ws) {
            if ring.subscriber_count() == 0 {
                g.remove(&ws);
            }
        }
    }

    pub fn active_workspace_count(&self) -> usize {
        self.rings.read().expect("hub read lock").len()
    }
}

impl Default for EventRingHub {
    fn default() -> Self {
        Self::new(DEFAULT_RING_MAX_ENTRIES, DEFAULT_RING_MAX_BYTES)
    }
}

pub struct RingSubscription {
    ws: WorkspaceId,
    ring: Arc<EventRing>,
    hub: Option<Arc<EventRingHub>>,
}

impl RingSubscription {
    pub fn ring(&self) -> &Arc<EventRing> {
        &self.ring
    }
}

impl Drop for RingSubscription {
    fn drop(&mut self) {
        let remaining = self.ring.remove_subscriber();
        if remaining == 0 {
            if let Some(hub) = &self.hub {
                hub.release_if_empty(self.ws);
            }
        }
    }
}

/// Formats a pre-encoded SSE frame into immutable `Bytes` once at commit time.
pub fn format_sse_frame(event_name: &str, seq: u64, data_json: &[u8]) -> Bytes {
    let mut buf = Vec::with_capacity(event_name.len() + data_json.len() + 48);
    buf.extend_from_slice(b"event: ");
    buf.extend_from_slice(event_name.as_bytes());
    buf.extend_from_slice(b"\nid: ");
    buf.extend_from_slice(seq.to_string().as_bytes());
    buf.extend_from_slice(b"\ndata: ");
    buf.extend_from_slice(data_json);
    buf.extend_from_slice(b"\n\n");
    Bytes::from(buf)
}
