import { afterEach, describe, expect, test, vi } from "vitest";
import { authStore } from "../store/authStore.ts";
import { chatStore, EMPTY_THREAD_DATA, MAIN_THREAD_ID } from "../store/chatStore.ts";
import {
  login,
  runSearch,
  sendMessage,
  skipToByok,
  switchEmbedSession,
  syncChatSnapshot,
  upsertProvider,
} from "../store/index.ts";
import { settingsStore } from "../store/settingsStore.ts";
import { workspaceStore } from "../store/workspaceStore.ts";
import { STORAGE_KEYS } from "../types/index.ts";

describe("Cross-account stale response isolation & race guards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  test("delayed Alice chatSnapshot resolving after switching to Bob writes zero Alice data", async () => {
    let resolveAliceSnap!: (res: Response) => void;
    const aliceSnapPromise = new Promise<Response>((resolve) => {
      resolveAliceSnap = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("Authorization") ?? "";
        const isAlice = auth === "Bearer emb_alice";
        const json = (b: unknown) =>
          new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

        if (url.endsWith("/v1/bootstrap")) {
          return json({
            version: "2.0.0",
            serverMode: "server",
            authMode: "account_hosted",
            capabilities: { multiUser: true, localCua: false, localFsWatcher: false },
            profile: { userName: "你", assistantName: "oka", communicationStyle: "", onboardingCompleted: true },
          });
        }
        if (url.endsWith("/v1/auth/me")) {
          return json({
            authenticated: true,
            username: isAlice ? "alice" : "bob",
            role: "user",
            workspaceId: isAlice ? "ws_alice" : "ws_bob",
            authMode: "account_hosted",
            modelConfigLocked: true,
          });
        }
        if (url.includes("/v1/chat/snapshot")) {
          if (isAlice) return aliceSnapPromise;
          return json({
            messages: [{ id: "m_bob", role: "assistant", status: "complete", createdAt: 2, blocks: [{ type: "text", markdown: "Bob only" }] }],
            tasks: [],
            decisions: [],
            inbox: [],
            snapshotSeq: 1,
          });
        }
        if (url.endsWith("/v1/events")) return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
        if (url.endsWith("/v1/usage/report")) return json({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
        if (url.endsWith("/v1/sandbox/policy")) return json({ backend: "auto", denyNetwork: false, autoSnapshotBeforeWrite: true, approvalMode: "ask_unsafe" });
        if (url.endsWith("/v1/triage/policy")) return json({ dropSelfOrigin: true, dedupeWindowSec: 60, threadKeyPassthrough: true });
        return json([]);
      }),
    );

    authStore.setState({ connected: true, token: "emb_alice", authMode: "account", baseUrl: "https://embed.example.com" });
    const staleAliceCall = syncChatSnapshot(MAIN_THREAD_ID);

    expect(await switchEmbedSession("emb_bob", "https://embed.example.com")).toBe(true);
    expect(chatStore.getState().byThread[MAIN_THREAD_ID].messages.some((m) => m.id === "m_bob")).toBe(true);

    resolveAliceSnap(
      new Response(
        JSON.stringify({
          messages: [{ id: "m_alice_stale", role: "assistant", status: "complete", createdAt: 1, blocks: [{ type: "text", markdown: "LEAK" }] }],
          tasks: [],
          decisions: [],
          inbox: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await staleAliceCall;

    const msgs = chatStore.getState().byThread[MAIN_THREAD_ID].messages;
    expect(msgs.some((m) => m.id === "m_alice_stale")).toBe(false);
    expect(msgs.some((m) => m.id === "m_bob")).toBe(true);
  });

  test("aborting standalone BYOK stream on login prevents stale writes to localStorage", async () => {
    let pushLateChunk!: () => void;
    const lateStream = new ReadableStream<Uint8Array>({
      start(controller) {
        pushLateChunk = () => {
          try {
            controller.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"STALE_BYOK"}}]}\n\n`));
            controller.close();
          } catch {
            // already errored/aborted
          }
        };
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const json = (b: unknown) =>
          new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
        if (url.endsWith("/v1/bootstrap")) {
          return json({
            version: "2.0.0",
            serverMode: "server",
            authMode: "account_hosted",
            capabilities: { multiUser: true, localCua: false, localFsWatcher: false },
            profile: { userName: "你", assistantName: "oka", communicationStyle: "", onboardingCompleted: true },
          });
        }
        if (url.endsWith("/v1/auth/login")) {
          return json({ token: "tok_acct", username: "bob", role: "user", workspaceId: "ws_bob" });
        }
        if (url.endsWith("/v1/auth/me")) {
          return json({ authenticated: true, username: "bob", role: "user", workspaceId: "ws_bob", authMode: "account_hosted", modelConfigLocked: true });
        }
        if (url.includes("/chat/completions")) {
          return new Response(lateStream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (url.includes("/v1/chat/snapshot")) return json({ messages: [], tasks: [], decisions: [], inbox: [] });
        if (url.endsWith("/v1/events")) return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
        if (url.endsWith("/v1/usage/report")) return json({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
        if (url.endsWith("/v1/sandbox/policy")) return json({ backend: "auto", denyNetwork: false, autoSnapshotBeforeWrite: true, approvalMode: "ask_unsafe" });
        if (url.endsWith("/v1/triage/policy")) return json({ dropSelfOrigin: true, dedupeWindowSec: 60, threadKeyPassthrough: true });
        return json([]);
      }),
    );

    await skipToByok("https://embed.example.com");
    await upsertProvider({
      id: "openai",
      name: "OpenAI",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-local-test",
      enabled: true,
      models: [{ id: "gpt-4.1", label: "gpt-4.1", contextWindow: 128000 }],
    });
    settingsStore.setState({ routing: { primary: { providerId: "openai", modelId: "gpt-4.1" } } });
    chatStore.setState({ byThread: { [MAIN_THREAD_ID]: { ...EMPTY_THREAD_DATA } } });

    expect(await sendMessage("hello local")).toBe(true);
    const localSnapshotBeforeLogin = localStorage.getItem(STORAGE_KEYS.LOCAL_DATA);

    expect(await login("bob", "password123", "https://embed.example.com")).toBe(true);
    pushLateChunk();
    await new Promise((r) => setTimeout(r, 20));

    expect(chatStore.getState().byThread[MAIN_THREAD_ID].messages).toHaveLength(0);
    expect(localStorage.getItem(STORAGE_KEYS.LOCAL_DATA)).toBe(localSnapshotBeforeLogin);
  });

  test("slow older runSearch does not overwrite newer fast runSearch results", async () => {
    let resolveSlow!: (res: Response) => void;
    const slowPromise = new Promise<Response>((resolve) => {
      resolveSlow = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("q=old")) return slowPromise;
        return new Response(
          JSON.stringify({ items: [{ type: "msg", title: "NEW_HIT", snippet: "fresh", threadId: "main", updatedAt: 2 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    authStore.setState({ connected: true, baseUrl: "http://127.0.0.1:7788" });
    const pOld = runSearch("old");
    const pNew = runSearch("new");
    await pNew;
    expect(workspaceStore.getState().searchHits[0]?.title).toBe("NEW_HIT");

    resolveSlow(
      new Response(
        JSON.stringify({ items: [{ type: "msg", title: "OLD_STALE", snippet: "old", threadId: "main", updatedAt: 1 }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await pOld;
    expect(workspaceStore.getState().searchHits[0]?.title).toBe("NEW_HIT");
  });
});
