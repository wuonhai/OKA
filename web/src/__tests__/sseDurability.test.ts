import { afterEach, describe, expect, test, vi } from "vitest";
import { SseClient } from "../api/sse.ts";
import { authStore } from "../store/authStore.ts";
import { chatStore, isThreadAwaitingReply, MAIN_THREAD_ID, setThreadAwaitingReply } from "../store/chatStore.ts";
import { handleServerEvent, syncChatSnapshot } from "../store/index.ts";
import type { ServerEvent } from "../types/index.ts";

describe("SSE durability, cursor handoff, retry control, and thread awaiting state", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("handles 2,000 stream_delta events with split multi-byte UTF-8 Chinese and EOF tail flush", async () => {
    const encoder = new TextEncoder();
    const received: ServerEvent[] = [];
    const expectedParts: string[] = [];

    const chunks: Uint8Array[] = [];
    for (let i = 1; i <= 2000; i++) {
      const text = i % 10 === 0 ? `你好${i}` : `a`;
      expectedParts.push(text);
      const isLast = i === 2000;
      const frame = `id: ${i}\ndata: ${JSON.stringify({ type: "stream_delta", payload: { message_id: "m1", delta: text } })}${isLast ? "" : "\n\n"}`;
      const bytes = encoder.encode(frame);
      if (i % 10 === 0 && bytes.length > 6) {
        // Split directly inside a 3-byte UTF-8 Chinese character
        const splitAt = bytes.indexOf(0xe4) + 1;
        if (splitAt > 0 && splitAt < bytes.length) {
          chunks.push(bytes.slice(0, splitAt));
          chunks.push(bytes.slice(splitAt));
          continue;
        }
      }
      chunks.push(bytes);
    }

    let cursor = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (cursor < chunks.length) {
          controller.enqueue(chunks[cursor++]);
        } else {
          controller.close();
        }
      },
    });

    let lastSeq = 0;
    const donePromise = new Promise<void>((resolve) => {
      const client = new SseClient({
        ctx: { getBaseUrl: () => "http://127.0.0.1:7788", getToken: () => "tok" },
        getAfterSeq: () => lastSeq,
        onSeq: (s) => { lastSeq = s; },
        onEvent: (ev) => {
          received.push(ev);
          if (received.length === 2000) {
            client.stop();
            resolve();
          }
        },
        onStatusChange: () => {},
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })),
      );
      client.start();
    });

    await donePromise;
    expect(received).toHaveLength(2000);
    expect(lastSeq).toBe(2000);
    const reconstructed = received.map((e) => (e.type === "stream_delta" ? e.payload.delta ?? "" : "")).join("");
    expect(reconstructed).toBe(expectedParts.join(""));
  });

  test("hands off snapshotSeq via both ?after_seq= and Last-Event-ID header", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/chat/snapshot")) {
        return new Response(
          JSON.stringify({ messages: [], tasks: [], decisions: [], inbox: [], snapshotSeq: 42 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("", { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);

    authStore.setState({ connected: true, token: "tok_seq", baseUrl: "http://127.0.0.1:7788" });
    await syncChatSnapshot(MAIN_THREAD_ID);

    let capturedUrl = "";
    let capturedLastId = "";
    const client = new SseClient({
      ctx: { getBaseUrl: () => "http://127.0.0.1:7788", getToken: () => "tok_seq" },
      getAfterSeq: () => 42,
      onSeq: () => {},
      onEvent: () => {},
      onStatusChange: () => {},
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedLastId = new Headers(init?.headers).get("Last-Event-ID") ?? "";
        client.stop();
        return new Response("", { status: 503 });
      }),
    );
    client.start();
    await Promise.resolve();
    expect(capturedUrl).toContain("?after_seq=42");
    expect(capturedLastId).toBe("42");
  });

  test("resync_required triggers syncAll()", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        urls.push(u);
        if (u.includes("/v1/chat/snapshot")) {
          return new Response(JSON.stringify({ messages: [], tasks: [], decisions: [], inbox: [], snapshotSeq: 7 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    authStore.setState({ connected: true, authMode: "account", baseUrl: "http://127.0.0.1:7788" });
    await handleServerEvent({ type: "resync_required", payload: {} });
    await new Promise((r) => setTimeout(r, 20));
    expect(urls.some((u) => u.includes("/v1/chat/snapshot"))).toBe(true);
    expect(urls.some((u) => u.includes("/v1/artifacts"))).toBe(true);
  });

  test("10 consecutive 503 responses never spawn duplicate retry timers (timer count === 1)", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        attempts += 1;
        return new Response("Service Unavailable", { status: 503 });
      }),
    );

    const client = new SseClient({
      ctx: { getBaseUrl: () => "http://127.0.0.1:7788", getToken: () => "tok" },
      getAfterSeq: () => 0,
      onSeq: () => {},
      onEvent: () => {},
      onStatusChange: () => {},
    });

    client.start();
    for (let i = 0; i < 10; i++) {
      await vi.runOnlyPendingTimersAsync();
      expect(vi.getTimerCount()).toBe(1);
    }
    expect(attempts).toBeGreaterThanOrEqual(10);
    client.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("awaitingReply is isolated per thread", () => {
    chatStore.setState({ activeThreadId: MAIN_THREAD_ID, awaitingReplyByThread: {}, awaitingReply: false });
    setThreadAwaitingReply(MAIN_THREAD_ID, true);
    expect(isThreadAwaitingReply(chatStore.getState(), MAIN_THREAD_ID)).toBe(true);
    expect(isThreadAwaitingReply(chatStore.getState(), "thr_1")).toBe(false);

    chatStore.setState((p) => ({
      activeThreadId: "thr_1",
      awaitingReply: Boolean(p.awaitingReplyByThread["thr_1"]),
    }));
    expect(chatStore.getState().awaitingReply).toBe(false);

    setThreadAwaitingReply("thr_1", false);
    expect(isThreadAwaitingReply(chatStore.getState(), MAIN_THREAD_ID)).toBe(true);
  });
});
