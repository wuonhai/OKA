import { render } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { attachEmbedPostMessageListener, parseAllowedAncestorOrigins } from "../api/embed.ts";
import { isSameApiOrigin } from "../api/http.ts";
import { DecisionCardView } from "../components/chat/DecisionCardView.tsx";
import { MessageItem } from "../components/chat/MessageItem.tsx";
import { isSafeHttpUrl, isSafeResourceUrl } from "../lib/utils.ts";
import { authStore } from "../store/authStore.ts";
import { logout } from "../store/index.ts";
import { DEFAULT_COMPACTION, DEFAULT_SANDBOX, DEFAULT_TRIAGE, settingsStore } from "../store/settingsStore.ts";
import { STORAGE_KEYS } from "../types/index.ts";

describe("Embed postMessage security, URL fuzzing, and logout cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  test("rejects forged postMessage from untrusted origin, null origin, non-parent, and top-level window", () => {
    const onToken = vi.fn();
    const fakeParent = {} as Window;
    const fakeOther = {} as Window;
    const origTop = Object.getOwnPropertyDescriptor(window, "top");
    const origParent = Object.getOwnPropertyDescriptor(window, "parent");

    const cleanup = attachEmbedPostMessageListener(
      onToken,
      () => parseAllowedAncestorOrigins(["https://trusted.example.com"], "https://oka.example.com"),
    );

    try {
      // 1. Top-level window (self === top)
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "oka:embed-token", token: "tok_top" },
          origin: "https://trusted.example.com",
          source: window,
        }),
      );
      expect(onToken).not.toHaveBeenCalled();

      // Simulate iframe environment
      Object.defineProperty(window, "top", { value: fakeParent, configurable: true });
      Object.defineProperty(window, "parent", { value: fakeParent, configurable: true });

      // 2. Non-parent source
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "oka:embed-token", token: "tok_other" },
          origin: "https://trusted.example.com",
          source: fakeOther,
        }),
      );
      // 3. Null origin
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "oka:embed-token", token: "tok_null" },
          origin: "null",
          source: fakeParent,
        }),
      );
      // 4. Untrusted origin
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "oka:embed-token", token: "tok_evil" },
          origin: "https://evil.example.com",
          source: fakeParent,
        }),
      );
      expect(onToken).not.toHaveBeenCalled();

      // 5. Valid parent + trusted origin — ignores cross-origin baseUrl and never writes localStorage
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "oka:embed-token", token: "tok_ok", baseUrl: "https://evil.example.com" },
          origin: "https://trusted.example.com",
          source: fakeParent,
        }),
      );
      expect(onToken).toHaveBeenCalledTimes(1);
      expect(onToken).toHaveBeenCalledWith("tok_ok");
      expect(localStorage.getItem(STORAGE_KEYS.SERVER_URL)).toBeNull();
    } finally {
      cleanup();
      if (origTop) Object.defineProperty(window, "top", origTop);
      if (origParent) Object.defineProperty(window, "parent", origParent);
    }
  });

  test("blocks dangerous URLs in helpers, MessageItem, DecisionCardView, and cross-origin auth check", () => {
    const badUrls = [
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "data:image/svg+xml,<svg onload=alert(1)>",
      "//evil.com/payload.png",
    ];
    for (const u of badUrls) {
      expect(isSafeHttpUrl(u), `isSafeHttpUrl(${u})`).toBe(false);
      expect(isSafeResourceUrl(u, true), `isSafeResourceUrl(${u})`).toBe(false);
    }
    expect(isSafeResourceUrl("data:image/png;base64,iVBORw0KGgo=", true)).toBe(true);
    expect(isSafeResourceUrl("/v1/artifacts/a1/download", false)).toBe(true);
    expect(isSameApiOrigin("https://api.example.com", "https://api.example.com/v1/chat")).toBe(true);
    expect(isSameApiOrigin("https://api.example.com", "https://evil.example.com/steal")).toBe(false);

    const { container } = render(
      <div>
        <MessageItem
          msg={{
            id: "m_xss",
            role: "assistant",
            status: "complete",
            createdAt: 1,
            blocks: [
              { type: "image", artifact_id: "i1", url: "javascript:alert(1)", alt: "bad-img" },
              { type: "video", artifact_id: "v1", url: "//evil.com/v.mp4", title: "bad-vid" },
            ],
          }}
          decisions={[]}
          artifacts={[]}
          showTime={false}
          highlighted={false}
          onQuote={() => {}}
        />
        <DecisionCardView
          card={{
            decisionId: "d_xss",
            kind: "approval",
            status: "pending",
            title: "t",
            body: "b",
            screenshotUrl: "data:text/html,<script>alert(1)</script>",
            allowCustomInput: false,
            options: [],
            createdAt: 1,
          }}
        />
      </div>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("video")).toBeNull();
  });

  test("logout clears tokens, scoped identity, and resets compaction/sandbox/triage", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, "tok_alice");
    localStorage.setItem(STORAGE_KEYS.AUTH_MODE, "account");
    localStorage.setItem("oka.identity.scope.account%3Aacc_a.name", "AliceCustom");
    localStorage.setItem("oka.library.spaces.account%3Aacc_a", '["a1"]');

    authStore.setState({
      connected: true,
      token: "tok_alice",
      authMode: "account",
      bootstrap: {
        version: "2.0.0",
        serverMode: "server",
        authMode: "account_hosted",
        accountId: "acc_a",
        capabilities: { multiUser: true, localCua: false, localFsWatcher: false },
        profile: { userName: "你", assistantName: "oka", communicationStyle: "", onboardingCompleted: true },
      },
    });
    settingsStore.setState({
      compaction: { autoCompactPercent: 40, keepRecentTurns: 3 },
      sandbox: { backend: "local", denyNetwork: true, autoSnapshotBeforeWrite: false, approvalMode: "strict" },
      triage: { dropSelfOrigin: false, dedupeWindowSec: 0, threadKeyPassthrough: false },
    });

    await logout();

    expect(localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)).toBeNull();
    expect(localStorage.getItem(STORAGE_KEYS.AUTH_MODE)).toBeNull();
    expect(localStorage.getItem("oka.identity.scope.account%3Aacc_a.name")).toBeNull();
    expect(localStorage.getItem("oka.library.spaces.account%3Aacc_a")).toBeNull();
    expect(settingsStore.getState().compaction).toEqual(DEFAULT_COMPACTION);
    expect(settingsStore.getState().sandbox).toEqual(DEFAULT_SANDBOX);
    expect(settingsStore.getState().triage).toEqual(DEFAULT_TRIAGE);
  });
});
