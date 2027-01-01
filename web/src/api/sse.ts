import type { ServerEvent } from "../types/index.ts";
import { isSameApiOrigin, resolveApiUrl, type HttpContext } from "./http.ts";

export interface SseClientOptions {
  ctx: HttpContext;
  getAfterSeq: () => number;
  onSeq: (seq: number) => void;
  onEvent: (event: ServerEvent) => void;
  onStatusChange: (connected: boolean) => void;
}

export class SseClient {
  private abort: AbortController | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 2000;
  private generation = 0;
  private stopped = true;

  constructor(private readonly opts: SseClientOptions) {}

  start(): void {
    this.stop();
    this.stopped = false;
    this.backoffMs = 2000;
    const gen = ++this.generation;
    void this.loop(gen);
  }

  stop(): void {
    this.stopped = true;
    ++this.generation;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.abort) {
      this.abort.abort();
      this.abort = null;
    }
    this.opts.onStatusChange(false);
  }

  private scheduleRetry(gen: number): void {
    if (this.stopped || gen !== this.generation) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, Math.round(this.backoffMs * 1.6));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped && gen === this.generation) {
        void this.loop(gen);
      }
    }, delay);
  }

  private async loop(gen: number): Promise<void> {
    if (this.stopped || gen !== this.generation) return;
    const afterSeq = this.opts.getAfterSeq();
    const qs = afterSeq > 0 ? `?after_seq=${encodeURIComponent(String(afterSeq))}` : "";
    const baseUrl = this.opts.ctx.getBaseUrl();
    const url = resolveApiUrl(baseUrl, `/v1/events${qs}`);
    const headers = new Headers({ Accept: "text/event-stream" });
    if (afterSeq > 0) {
      headers.set("Last-Event-ID", String(afterSeq));
    }
    const token = this.opts.ctx.getToken();
    if (token && isSameApiOrigin(baseUrl, url)) {
      headers.set("Authorization", `Bearer ${token}`);
    }

    const controller = new AbortController();
    this.abort = controller;
    let shouldRetry = true;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (this.stopped || gen !== this.generation) return;
      if (res.status === 401) {
        shouldRetry = false;
        this.opts.onStatusChange(false);
        this.opts.ctx.onUnauthorized?.();
        return;
      }
      if (!res.ok || !res.body) {
        return;
      }
      this.backoffMs = 2000;
      this.opts.onStatusChange(true);

      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!this.stopped && gen === this.generation) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode().replace(/\r\n/g, "\n");
          let tailIdx = buffer.indexOf("\n\n");
          while (tailIdx !== -1) {
            const frame = buffer.slice(0, tailIdx);
            buffer = buffer.slice(tailIdx + 2);
            this.parseFrame(frame);
            tailIdx = buffer.indexOf("\n\n");
          }
          if (buffer.trim()) {
            this.parseFrame(buffer);
            buffer = "";
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          this.parseFrame(frame);
          idx = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // handled in finally via single retry scheduler
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      if (this.abort === controller) this.abort = null;
      if (!this.stopped && gen === this.generation) {
        this.opts.onStatusChange(false);
        if (shouldRetry) {
          this.scheduleRetry(gen);
        }
      }
    }
  }

  private parseFrame(frame: string): void {
    const lines = frame.split("\n");
    let eventName = "";
    let idStr = "";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue; // ignore heartbeat comment `: ping`
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("id:")) idStr = line.slice(3).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (idStr) {
      const parsedId = Number.parseInt(idStr, 10);
      if (Number.isFinite(parsedId) && parsedId > 0) this.opts.onSeq(parsedId);
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join("\n");
    try {
      const json = JSON.parse(rawData) as Record<string, unknown>;
      if (typeof json.seq === "number" && json.seq > 0) this.opts.onSeq(json.seq);
      if (typeof json.type === "string" && "payload" in json) {
        this.opts.onEvent(json as unknown as ServerEvent);
      } else if (eventName) {
        this.opts.onEvent({ type: eventName, payload: json } as unknown as ServerEvent);
      } else if (typeof json.type === "string") {
        this.opts.onEvent({ type: json.type, payload: json } as unknown as ServerEvent);
      }
    } catch {
      // ignore malformed frame
    }
  }
}
