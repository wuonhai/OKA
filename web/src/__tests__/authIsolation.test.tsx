import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { displayName, loadIdentity, saveName } from "../lib/identity.ts";
import { authStore, getAccountScopeKey, getExplicitAccountScope } from "../store/authStore.ts";
import { chatStore } from "../store/chatStore.ts";
import { initApp, switchEmbedSession, syncAll } from "../store/index.ts";
import { settingsStore } from "../store/settingsStore.ts";

describe("Multi-account & Embed session isolation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", "/");
    }
  });

  test("identityKey isolates two accounts sharing default userName 你", () => {
    const profile = { userName: "你", assistantName: "oka", communicationStyle: "", onboardingCompleted: true };
    loadIdentity(profile, "account:acc_a");
    saveName("小A专属", "oka.identity.scope." + encodeURIComponent("account:acc_a"));
    expect(displayName(profile, "account:acc_a")).toBe("小A专属");

    loadIdentity(profile, "account:acc_b");
    expect(displayName(profile, "account:acc_b")).toBe("oka");
    expect(displayName(profile, "account:acc_a")).toBe("oka");
  });

  test("switchEmbedSession wipes Alice state completely before loading Bob", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      const isAlice = auth === "Bearer emb_alice";

      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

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
        return json({
          messages: [
            {
              id: isAlice ? "m_alice" : "m_bob",
              role: "assistant",
              status: "complete",
              createdAt: 1,
              blocks: [{ type: "text", markdown: isAlice ? "Alice Secret" : "Bob Welcome" }],
            },
          ],
          tasks: [],
          decisions: [],
        });
      }
      if (url.endsWith("/v1/channels")) {
        return json(
          isAlice
            ? [{ id: "feishu", provider: "feishu", name: "飞书", enabled: true, connected: true, emojiAckEnabled: false }]
            : [],
        );
      }
      if (url.endsWith("/v1/events")) {
        return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.endsWith("/v1/models/routing")) return json({ primary: null });
      if (url.endsWith("/v1/models/compaction")) return json({ enabled: true });
      if (url.endsWith("/v1/usage/report")) return json({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
      if (url.endsWith("/v1/sandbox/policy")) return json({ backend: "local", denyNetwork: false, autoSnapshotBeforeWrite: true, approvalMode: "ask_unsafe" });
      if (url.endsWith("/v1/triage/policy")) return json({ dropSelfOrigin: true, dedupeWindowSec: 60, threadKeyPassthrough: true });
      return json([]);
    });

    vi.stubGlobal("fetch", fetchMock);

    expect(await switchEmbedSession("emb_alice", "https://embed.example.com")).toBe(true);
    expect(getExplicitAccountScope(authStore.getState())).toBe("embed:ws_alice:alice");
    expect(getAccountScopeKey(authStore.getState())).toBe("embed:ws_alice:alice");
    expect(chatStore.getState().byThread.main.messages.some((m) => m.id === "m_alice")).toBe(true);
    expect(settingsStore.getState().channels).toHaveLength(1);

    expect(await switchEmbedSession("emb_bob", "https://embed.example.com")).toBe(true);
    expect(getExplicitAccountScope(authStore.getState())).toBe("embed:ws_bob:bob");
    expect(chatStore.getState().byThread.main.messages.some((m) => m.id === "m_alice")).toBe(false);
    expect(chatStore.getState().byThread.main.messages.some((m) => m.id === "m_bob")).toBe(true);
    expect(settingsStore.getState().channels).toHaveLength(0);

    const calledUrls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(calledUrls.some((u) => u.includes("/v1/models/providers"))).toBe(false);
    expect(calledUrls.some((u) => u.includes("/v1/models/routing"))).toBe(false);
    expect(calledUrls.some((u) => u.includes("/v1/models/compaction"))).toBe(false);
  });

  test("syncAll skips /v1/models/* when modelConfigLocked is true and fetches them when false", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.includes("/v1/chat/snapshot")) return json({ messages: [], tasks: [], decisions: [] });
      if (url.endsWith("/v1/models/routing")) return json({ primary: null });
      if (url.endsWith("/v1/models/compaction")) return json({ enabled: true });
      if (url.endsWith("/v1/usage/report")) return json({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
      if (url.endsWith("/v1/sandbox/policy")) return json({ backend: "local", denyNetwork: false, autoSnapshotBeforeWrite: true, approvalMode: "ask_unsafe" });
      if (url.endsWith("/v1/triage/policy")) return json({ dropSelfOrigin: true, dedupeWindowSec: 60, threadKeyPassthrough: true });
      return json([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    authStore.setState({
      baseUrl: "https://embed.example.com",
      connected: true,
      isEmbed: false,
      authMode: "account",
      authInfo: {
        authenticated: true,
        username: "regular",
        role: "user",
        workspaceId: "ws_user",
        authMode: "account_hosted",
        modelConfigLocked: true,
      },
    });
    await syncAll();
    const lockedUrls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(lockedUrls.some((u) => u.includes("/v1/models/providers"))).toBe(false);
    expect(lockedUrls.some((u) => u.includes("/v1/models/routing"))).toBe(false);
    expect(lockedUrls.some((u) => u.includes("/v1/models/compaction"))).toBe(false);

    fetchMock.mockClear();
    authStore.setState({
      authInfo: {
        authenticated: true,
        username: "admin",
        role: "admin",
        workspaceId: "ws_admin",
        authMode: "account_hosted",
        modelConfigLocked: false,
      },
    });
    await syncAll();
    const adminUrls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(adminUrls.some((u) => u.includes("/v1/models/providers"))).toBe(true);
    expect(adminUrls.some((u) => u.includes("/v1/models/routing"))).toBe(true);
    expect(adminUrls.some((u) => u.includes("/v1/models/compaction"))).toBe(true);
  });

  test("initApp strips #embed_token= on same-document hashchange and switches embed session", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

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
          authenticated: auth === "Bearer emb_bob",
          username: "bob",
          role: "user",
          workspaceId: "ws_bob",
          authMode: "account_hosted",
          modelConfigLocked: true,
        });
      }
      if (url.includes("/v1/chat/snapshot")) return json({ messages: [], tasks: [], decisions: [] });
      if (url.endsWith("/v1/events")) return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
      if (url.endsWith("/v1/usage/report")) return json({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
      if (url.endsWith("/v1/sandbox/policy")) return json({ backend: "local", denyNetwork: false, autoSnapshotBeforeWrite: true, approvalMode: "ask_unsafe" });
      if (url.endsWith("/v1/triage/policy")) return json({ dropSelfOrigin: true, dedupeWindowSec: 60, threadKeyPassthrough: true });
      return json([]);
    });

    vi.stubGlobal("fetch", fetchMock);
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");
    window.history.replaceState(null, "", "/");
    replaceStateSpy.mockClear();

    authStore.setState({
      baseUrl: "https://embed.example.com",
      token: null,
      isEmbed: false,
      authMode: null,
      connected: false,
      authInfo: null,
      authScreenVisible: false,
    });

    const cleanup = initApp();
    try {
      window.location.hash = "#embed_token=emb_bob";
      window.dispatchEvent(new Event("hashchange"));

      await waitFor(() => {
        expect(window.location.hash).toBe("");
        expect(authStore.getState().isEmbed).toBe(true);
        expect(authStore.getState().authInfo?.username).toBe("bob");
      });
      expect(replaceStateSpy).toHaveBeenCalledWith(null, "", "/");
    } finally {
      cleanup();
    }
  });
});
