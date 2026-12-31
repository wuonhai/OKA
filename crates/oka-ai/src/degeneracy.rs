use bytes::BytesMut;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DegeneracyTrip {
    VerbatimRepetition {
        period_bytes: usize,
        repeats: usize,
        span_bytes: usize,
    },
    RunawayToolArgs {
        tool_index: usize,
        reason: &'static str,
    },
}

/// Detects verbatim tail repetition in reasoning/text streams.
/// Trips when a repeating chunk repeats at least `min_repeats` times (default 6)
/// and covers at least `min_span_bytes` (default 8192).
///
/// Uses a bounded sliding tail buffer and period-gated scanning to stay fast
/// (no O(N^2) blowup over long outputs).
pub struct ReasoningLoopDetector {
    tail: BytesMut,
    max_tail: usize,
    min_repeats: usize,
    min_span_bytes: usize,
    bytes_since_check: usize,
    check_interval: usize,
}

impl ReasoningLoopDetector {
    pub fn new(min_repeats: usize, min_span_bytes: usize) -> Self {
        let max_tail = (min_span_bytes * 2).max(16_384);
        Self {
            tail: BytesMut::with_capacity(max_tail.min(32_768)),
            max_tail,
            min_repeats: min_repeats.max(2),
            min_span_bytes: min_span_bytes.max(16),
            bytes_since_check: 0,
            check_interval: 256,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Option<DegeneracyTrip> {
        if chunk.is_empty() {
            return None;
        }
        self.tail.extend_from_slice(chunk);
        if self.tail.len() > self.max_tail {
            let excess = self.tail.len() - self.max_tail;
            let _ = self.tail.split_to(excess);
        }
        self.bytes_since_check += chunk.len();
        if self.tail.len() < self.min_span_bytes || self.bytes_since_check < self.check_interval {
            return None;
        }
        self.bytes_since_check = 0;
        self.detect_suffix_repetition()
    }

    fn detect_suffix_repetition(&self) -> Option<DegeneracyTrip> {
        let buf = &self.tail[..];
        let n = buf.len();
        let max_period = n / self.min_repeats;
        if max_period < 1 {
            return None;
        }
        // Check candidate periods using last-byte anchor matching to skip quickly.
        let last = buf[n - 1];
        let mut p = 1usize;
        while p <= max_period {
            let prev_end = n - 1 - p;
            if buf[prev_end] != last {
                p += 1;
                continue;
            }
            // Fast probe: ensure the previous period matches before counting repeats.
            let mut repeats = 1usize;
            while (repeats + 1) * p <= n {
                let a_start = n - (repeats + 1) * p;
                let a_end = a_start + p;
                let b_start = n - p;
                if &buf[a_start..a_end] == &buf[b_start..n] {
                    repeats += 1;
                } else {
                    break;
                }
            }
            let span = repeats * p;
            if repeats >= self.min_repeats && span >= self.min_span_bytes {
                return Some(DegeneracyTrip::VerbatimRepetition {
                    period_bytes: p,
                    repeats,
                    span_bytes: span,
                });
            }
            p += 1;
        }
        None
    }

    pub fn reset(&mut self) {
        self.tail.clear();
        self.bytes_since_check = 0;
    }
}

impl Default for ReasoningLoopDetector {
    fn default() -> Self {
        Self::new(6, 8192)
    }
}

/// Guards against runaway or deeply nested streaming tool call arguments.
pub struct RunawayToolInputDetector {
    max_bytes: usize,
    max_depth: usize,
    seen_bytes: Vec<usize>,
    depths: Vec<usize>,
    in_string: Vec<bool>,
    escaped: Vec<bool>,
}

impl RunawayToolInputDetector {
    pub fn new(max_bytes: usize, max_depth: usize) -> Self {
        Self {
            max_bytes,
            max_depth,
            seen_bytes: Vec::new(),
            depths: Vec::new(),
            in_string: Vec::new(),
            escaped: Vec::new(),
        }
    }

    pub fn push(&mut self, tool_index: usize, chunk: &[u8]) -> Option<DegeneracyTrip> {
        if tool_index >= self.seen_bytes.len() {
            let new_len = tool_index + 1;
            self.seen_bytes.resize(new_len, 0);
            self.depths.resize(new_len, 0);
            self.in_string.resize(new_len, false);
            self.escaped.resize(new_len, false);
        }
        self.seen_bytes[tool_index] += chunk.len();
        if self.seen_bytes[tool_index] > self.max_bytes {
            return Some(DegeneracyTrip::RunawayToolArgs {
                tool_index,
                reason: "tool arguments exceeded byte budget",
            });
        }
        let mut depth = self.depths[tool_index];
        let mut in_str = self.in_string[tool_index];
        let mut esc = self.escaped[tool_index];
        for &b in chunk {
            if in_str {
                if esc {
                    esc = false;
                } else if b == b'\\' {
                    esc = true;
                } else if b == b'"' {
                    in_str = false;
                }
            } else {
                match b {
                    b'"' => in_str = true,
                    b'{' | b'[' => {
                        depth += 1;
                        if depth > self.max_depth {
                            return Some(DegeneracyTrip::RunawayToolArgs {
                                tool_index,
                                reason: "tool arguments exceeded max JSON nesting depth",
                            });
                        }
                    }
                    b'}' | b']' => depth = depth.saturating_sub(1),
                    _ => {}
                }
            }
        }
        self.depths[tool_index] = depth;
        self.in_string[tool_index] = in_str;
        self.escaped[tool_index] = esc;
        None
    }
}

impl Default for RunawayToolInputDetector {
    fn default() -> Self {
        Self::new(256 * 1024, 64)
    }
}
