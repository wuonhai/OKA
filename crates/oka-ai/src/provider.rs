use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};

use bytes::Bytes;

use crate::types::ProviderResponse;

#[derive(Debug, Clone)]
pub struct FauxStep {
    pub response: ProviderResponse,
    pub delay: Duration,
    pub stream_chunks: Vec<Bytes>,
}

impl FauxStep {
    pub fn immediate(response: ProviderResponse) -> Self {
        Self {
            response,
            delay: Duration::ZERO,
            stream_chunks: Vec::new(),
        }
    }
}

/// Deterministic scripted provider for unit tests, DST, and benchmarks.
#[derive(Clone, Default)]
pub struct FauxProvider {
    queue: Arc<Mutex<VecDeque<FauxStep>>>,
    fallback: Arc<Mutex<Option<ProviderResponse>>>,
}

impl FauxProvider {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&self, step: FauxStep) {
        self.queue.lock().expect("faux lock").push_back(step);
    }

    pub fn set_fallback(&self, resp: ProviderResponse) {
        *self.fallback.lock().expect("faux lock") = Some(resp);
    }

    #[cfg(feature = "http")]
    pub async fn call<F>(&self, mut on_delta: F) -> Result<ProviderResponse, crate::types::AiError>
    where
        F: FnMut(crate::types::LlmStreamDelta),
    {
        use crate::{degeneracy::ReasoningLoopDetector, types::{AiError, LlmStreamDelta}};
        let step = {
            let mut q = self.queue.lock().expect("faux lock");
            q.pop_front()
        };
        let step = match step {
            Some(s) => s,
            None => {
                let fb = self.fallback.lock().expect("faux lock").clone();
                match fb {
                    Some(r) => FauxStep::immediate(r),
                    None => return Err(AiError::FauxExhausted),
                }
            }
        };
        if !step.delay.is_zero() {
            tokio::time::sleep(step.delay).await;
        }
        let mut detector = ReasoningLoopDetector::default();
        for chunk in step.stream_chunks {
            if let Some(trip) = detector.push(&chunk) {
                return Err(AiError::Degeneracy(format!("{trip:?}")));
            }
            on_delta(LlmStreamDelta::TextDelta(chunk));
        }
        let done = step.response.clone();
        on_delta(LlmStreamDelta::Done(done.clone()));
        Ok(done)
    }
}

#[cfg(feature = "http")]
mod http_impl {
    use std::{collections::VecDeque, convert::Infallible, time::Duration};

    use bytes::Bytes;
    use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};

    use crate::{
        decoder::ProviderStreamDecoder,
        sse::SseParser,
        types::{AiError, LlmStreamDelta, ProviderApi, ProviderResponse, StopReason},
        wire_cache::PreparedWireRequest,
    };

    const MAX_RETRIES: usize = 5;
    const SSE_CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(180);
    const DEFAULT_BASE_RETRY_DELAY: Duration = Duration::from_millis(500);
    const MAX_RATE_LIMIT_DELAY: Duration = Duration::from_secs(60);

    fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
        let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim();
        if let Ok(secs) = raw.parse::<u64>() {
            return Some(Duration::from_secs(secs).min(MAX_RATE_LIMIT_DELAY));
        }
        if let Ok(secs) = raw.parse::<f64>() {
            if secs.is_finite() && secs >= 0.0 {
                return Some(Duration::from_secs_f64(secs.min(MAX_RATE_LIMIT_DELAY.as_secs_f64())));
            }
        }
        None
    }

    fn is_retryable_status(status: reqwest::StatusCode, body: &str) -> bool {
        let code = status.as_u16();
        if code == 401 || code == 402 || code == 400 || code == 403 || code == 404 {
            return false;
        }
        let body_lc = body.to_ascii_lowercase();
        if body_lc.contains("insufficient_quota")
            || body_lc.contains("insufficient balance")
            || body_lc.contains("invalid_api_key")
            || body_lc.contains("authentication_error")
            || body_lc.contains("quota exceeded")
        {
            return false;
        }
        code == 408 || code == 409 || code == 429 || code >= 500
    }

    fn is_retryable_stream_error(msg: &str) -> bool {
        let lc = msg.to_ascii_lowercase();
        if lc.contains("insufficient_quota")
            || lc.contains("insufficient balance")
            || lc.contains("invalid_api_key")
            || lc.contains("authentication_error")
            || lc.contains("invalid_request_error")
        {
            return false;
        }
        lc.contains("overloaded")
            || lc.contains("rate_limit")
            || lc.contains("server_error")
            || lc.contains("api_error")
            || lc.contains("service_unavailable")
            || lc.contains("temporarily unavailable")
            || lc.contains("server_busy")
            || lc.contains("internal_error")
            || lc.contains("upstream")
            || lc.contains("connection")
            || lc.contains("eof")
            || lc.contains("reset")
            || lc.contains("502")
            || lc.contains("503")
            || lc.contains("504")
    }

    /// Streaming HTTP client that writes `PreparedWireRequest.chunks` directly
    /// into the request body with an exact `Content-Length` (no chunked transfer
    /// encoding and no flattening copy), negotiates HTTP/2 when available, and
    /// decodes SSE deltas into typed `ProviderResponse`.
    #[derive(Clone)]
    pub struct HttpProviderClient {
        http: reqwest::Client,
        idle_timeout: Duration,
        base_retry_delay: Duration,
    }

    impl HttpProviderClient {
        pub fn new() -> Self {
            Self::with_retry_config(SSE_CHUNK_IDLE_TIMEOUT, DEFAULT_BASE_RETRY_DELAY)
        }

        pub fn with_retry_config(idle_timeout: Duration, base_retry_delay: Duration) -> Self {
            Self {
                http: reqwest::Client::builder()
                    .connect_timeout(Duration::from_secs(30))
                    .pool_idle_timeout(Duration::from_secs(30))
                    .tcp_nodelay(true)
                    .build()
                    .expect("reqwest client"),
                idle_timeout,
                base_retry_delay,
            }
        }

        fn retry_delay(&self, attempt: usize) -> Duration {
            let factor = 1u32 << attempt.min(5);
            self.base_retry_delay.saturating_mul(factor)
        }

        fn status_retry_delay(
            &self,
            status: reqwest::StatusCode,
            headers: &reqwest::header::HeaderMap,
            attempt: usize,
        ) -> Duration {
            let code = status.as_u16();
            let base = if code == 429 {
                // Scale 10x relative to `base_retry_delay` (5s default -> 5s, 10s, 20s, 40s, 60s;
                // fast in unit tests configured with small `base_retry_delay`).
                self.retry_delay(attempt)
                    .saturating_mul(10)
                    .min(MAX_RATE_LIMIT_DELAY)
            } else if matches!(code, 502 | 503 | 504) {
                self.retry_delay(attempt)
                    .saturating_mul(4)
                    .min(MAX_RATE_LIMIT_DELAY)
            } else {
                self.retry_delay(attempt).min(MAX_RATE_LIMIT_DELAY)
            };
            match parse_retry_after(headers) {
                Some(ra) => base.max(ra).min(MAX_RATE_LIMIT_DELAY),
                None => base,
            }
        }

        pub async fn stream_request<F>(
            &self,
            api: ProviderApi,
            endpoint: &str,
            api_key: &str,
            wire: PreparedWireRequest,
            on_delta: F,
        ) -> Result<ProviderResponse, AiError>
        where
            F: FnMut(LlmStreamDelta),
        {
            self.stream_request_inner(api, endpoint, api_key, &wire, false, on_delta)
                .await
        }

        pub async fn stream_request_buffered(
            &self,
            api: ProviderApi,
            endpoint: &str,
            api_key: &str,
            wire: PreparedWireRequest,
        ) -> Result<ProviderResponse, AiError> {
            self.stream_request_inner(api, endpoint, api_key, &wire, true, |_| {})
                .await
        }

        async fn stream_request_inner<F>(
            &self,
            api: ProviderApi,
            endpoint: &str,
            api_key: &str,
            wire: &PreparedWireRequest,
            retry_midstream: bool,
            mut on_delta: F,
        ) -> Result<ProviderResponse, AiError>
        where
            F: FnMut(LlmStreamDelta),
        {
            for attempt in 0..=MAX_RETRIES {
                let body = reqwest::Body::wrap(ChunkVecBody::new(&wire.chunks));

                let mut req = self
                    .http
                    .post(endpoint)
                    .header(CONTENT_TYPE, "application/json")
                    .header(ACCEPT, "text/event-stream")
                    .body(body);

                req = match api {
                    ProviderApi::AnthropicMessages => req
                        .header("x-api-key", api_key)
                        .header("anthropic-version", "2023-06-01"),
                    _ => req.header(AUTHORIZATION, format!("Bearer {api_key}")),
                };

                let mut resp = match req.send().await {
                    Ok(r) => r,
                    Err(e) => {
                        if attempt < MAX_RETRIES
                            && (e.is_timeout() || e.is_connect() || e.is_request() || e.is_body())
                        {
                            tokio::time::sleep(self.retry_delay(attempt)).await;
                            continue;
                        }
                        return Err(AiError::Request(e.to_string()));
                    }
                };

                if !resp.status().is_success() {
                    let status = resp.status();
                    let headers = resp.headers().clone();
                    let text = resp.text().await.unwrap_or_default();
                    if attempt < MAX_RETRIES && is_retryable_status(status, &text) {
                        tokio::time::sleep(self.status_retry_delay(status, &headers, attempt)).await;
                        continue;
                    }
                    return Err(AiError::Request(format!("HTTP {status}: {text}")));
                }

                let mut parser = SseParser::new();
                let mut decoder = ProviderStreamDecoder::new(api);
                let mut decode_err: Option<AiError> = None;
                let mut emitted_any_delta = false;
                let mut retry_stream = false;

                loop {
                    let next_chunk =
                        tokio::time::timeout(self.idle_timeout, resp.chunk()).await;
                    let chunk = match next_chunk {
                        Ok(Ok(Some(c))) => c,
                        Ok(Ok(None)) => break,
                        Ok(Err(e)) => {
                            if attempt < MAX_RETRIES && (retry_midstream || !emitted_any_delta) {
                                retry_stream = true;
                                break;
                            }
                            return Err(AiError::Request(e.to_string()));
                        }
                        Err(_) => {
                            if attempt < MAX_RETRIES && (retry_midstream || !emitted_any_delta) {
                                retry_stream = true;
                                break;
                            }
                            return Err(AiError::Request("SSE stream idle timeout".into()));
                        }
                    };

                    parser.feed(&chunk, |ev| {
                        if decode_err.is_some() {
                            return;
                        }
                        if let Err(err) = decoder.feed_event(&ev, &mut |d| {
                            emitted_any_delta = true;
                            on_delta(d);
                        }) {
                            decode_err = Some(err);
                        }
                    });
                    if let Some(err) = decode_err.take() {
                        if attempt < MAX_RETRIES && (retry_midstream || !emitted_any_delta) {
                            if let AiError::Request(ref msg) = err {
                                if is_retryable_stream_error(msg) {
                                    retry_stream = true;
                                    break;
                                }
                            }
                        }
                        return Err(err);
                    }
                }

                if retry_stream {
                    tokio::time::sleep(self.retry_delay(attempt)).await;
                    continue;
                }

                parser.finish(|ev| {
                    if decode_err.is_some() {
                        return;
                    }
                    if let Err(err) = decoder.feed_event(&ev, &mut |d| {
                        emitted_any_delta = true;
                        on_delta(d);
                    }) {
                        decode_err = Some(err);
                    }
                });
                if let Some(err) = decode_err.take() {
                    if attempt < MAX_RETRIES && (retry_midstream || !emitted_any_delta) {
                        if let AiError::Request(ref msg) = err {
                            if is_retryable_stream_error(msg) {
                                tokio::time::sleep(self.retry_delay(attempt)).await;
                                continue;
                            }
                        }
                    }
                    return Err(err);
                }

                let final_resp = decoder.finish();
                if !emitted_any_delta
                    && final_resp.blocks.is_empty()
                    && final_resp.stop_reason == StopReason::Stop
                    && final_resp.usage.output_tokens == 0
                    && attempt < MAX_RETRIES
                {
                    tokio::time::sleep(self.retry_delay(attempt)).await;
                    continue;
                }
                on_delta(LlmStreamDelta::Done(final_resp.clone()));
                return Ok(final_resp);
            }

            Err(AiError::Request("exhausted provider retries".into()))
        }
    }

    impl Default for HttpProviderClient {
        fn default() -> Self {
            Self::new()
        }
    }

    struct ChunkVecBody {
        chunks: VecDeque<Bytes>,
        remaining: usize,
    }

    impl ChunkVecBody {
        fn new(chunks: &[Bytes]) -> Self {
            let filtered: VecDeque<Bytes> = chunks
                .iter()
                .filter(|c| !c.is_empty())
                .cloned()
                .collect();
            let remaining = filtered.iter().map(Bytes::len).sum();
            Self {
                chunks: filtered,
                remaining,
            }
        }
    }

    impl http_body::Body for ChunkVecBody {
        type Data = Bytes;
        type Error = Infallible;

        fn poll_frame(
            mut self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
            match self.chunks.pop_front() {
                Some(buf) => {
                    self.remaining = self.remaining.saturating_sub(buf.len());
                    std::task::Poll::Ready(Some(Ok(http_body::Frame::data(buf))))
                }
                None => std::task::Poll::Ready(None),
            }
        }

        fn is_end_stream(&self) -> bool {
            self.chunks.is_empty()
        }

        fn size_hint(&self) -> http_body::SizeHint {
            http_body::SizeHint::with_exact(self.remaining as u64)
        }
    }
}

#[cfg(feature = "http")]
pub use http_impl::HttpProviderClient;
