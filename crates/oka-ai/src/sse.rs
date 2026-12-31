use bytes::{Bytes, BytesMut};

/// Zero-extra-alloc incremental SSE parser over a single reusable `BytesMut`.
pub struct SseParser {
    buf: BytesMut,
    current_event: Option<String>,
    data_buf: BytesMut,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: Bytes,
}

impl SseParser {
    pub fn new() -> Self {
        Self {
            buf: BytesMut::with_capacity(4096),
            current_event: None,
            data_buf: BytesMut::with_capacity(1024),
        }
    }

    /// Feeds a network chunk and invokes `on_event` for every completed SSE frame.
    pub fn feed<F: FnMut(SseEvent)>(&mut self, chunk: &[u8], mut on_event: F) {
        self.buf.extend_from_slice(chunk);
        loop {
            let Some(pos) = self.buf.iter().position(|&b| b == b'\n') else {
                break;
            };
            let mut line = self.buf.split_to(pos + 1);
            let mut slice = &line[..line.len() - 1];
            if slice.ends_with(b"\r") {
                slice = &slice[..slice.len() - 1];
            }
            self.process_line(slice, &mut on_event);
            line.clear();
        }
    }

    /// Flushes any trailing buffered SSE line/event when the HTTP body reaches EOF
    /// without a closing blank line.
    pub fn finish<F: FnMut(SseEvent)>(&mut self, mut on_event: F) {
        if !self.buf.is_empty() {
            let mut line = self.buf.split();
            let mut slice = &line[..];
            if slice.ends_with(b"\r") {
                slice = &slice[..slice.len() - 1];
            }
            self.process_line(slice, &mut on_event);
            line.clear();
        }
        if !self.data_buf.is_empty() {
            let data = self.data_buf.split().freeze();
            on_event(SseEvent {
                event: self.current_event.take(),
                data,
            });
        } else {
            self.current_event = None;
        }
    }

    fn process_line<F: FnMut(SseEvent)>(&mut self, slice: &[u8], on_event: &mut F) {
        if slice.is_empty() {
            if !self.data_buf.is_empty() {
                let data = self.data_buf.split().freeze();
                on_event(SseEvent {
                    event: self.current_event.take(),
                    data,
                });
            } else {
                self.current_event = None;
            }
        } else if slice.starts_with(b":") {
            // SSE comment / keep-alive ping
        } else if let Some(rest) = slice.strip_prefix(b"event:") {
            let rest = trim_leading_space(rest);
            self.current_event = Some(String::from_utf8_lossy(rest).into_owned());
        } else if let Some(rest) = slice.strip_prefix(b"data:") {
            let rest = trim_leading_space(rest);
            if !self.data_buf.is_empty() {
                self.data_buf.extend_from_slice(b"\n");
            }
            self.data_buf.extend_from_slice(rest);
        }
    }
}

impl Default for SseParser {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
fn trim_leading_space(s: &[u8]) -> &[u8] {
    s.strip_prefix(b" ").unwrap_or(s)
}
