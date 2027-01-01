import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { App } from "../App.tsx";
import { uiStore } from "../store/uiStore.ts";
import { STORAGE_KEYS } from "../types/index.ts";

describe("App smoke flow", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  test("renders AuthGate, skips into BYOK, hides header pill & exposes SidebarRail profile trigger", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        if (url.endsWith("/v1/bootstrap")) {
          return json({
            version: "2.0.0",
            serverMode: "local",
            authMode: "local_byok",
            capabilities: { multiUser: false, localCua: false, localFsWatcher: false },
            profile: { userName: "你", assistantName: "oka", communicationStyle: "", onboardingCompleted: true },
          });
        }
        if (url.endsWith("/v1/events")) {
          return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (url.endsWith("/v1/models/routing")) return json({ primary: null });
        if (url.endsWith("/v1/models/compaction")) return json({ enabled: true });
        if (url.endsWith("/v1/usage/report")) return json({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
        if (url.endsWith("/v1/sandbox/policy")) return json({ backend: "local", denyNetwork: false, autoSnapshotBeforeWrite: true, approvalMode: "ask_unsafe" });
        if (url.endsWith("/v1/triage/policy")) return json({ dropSelfOrigin: true, dedupeWindowSec: 60, threadKeyPassthrough: true });
        if (url.includes("/v1/chat/snapshot")) return json({ messages: [], tasks: [], decisions: [] });
        return json([]);
      }),
    );

    render(<App />);
    await waitFor(() => expect(screen.getByTestId("auth-gate")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("auth-skip-btn"));
    await waitFor(() => expect(screen.getByTestId("composer-shell")).toBeInTheDocument());
    expect(screen.queryByTestId("chat-header-pill")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dynamic-island")).not.toBeInTheDocument();
    // Default collapsed: 244px ThreadsPanel is hidden initially
    expect(uiStore.getState().sidebarCollapsed).toBe(true);
    expect(screen.queryByTestId("threads-collapse-btn")).not.toBeInTheDocument();

    // Open SideChatModal -> full history -> verify 1-click collapse button & no KEEP_THREADS write
    fireEvent.click(screen.getByTestId("rail-chat"));
    await waitFor(() => expect(screen.getByTestId("side-chat-modal")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("open-full-history-btn"));
    await waitFor(() => expect(screen.getByTestId("threads-collapse-btn")).toBeInTheDocument());
    expect(localStorage.getItem(STORAGE_KEYS.KEEP_THREADS)).toBeNull();
    fireEvent.click(screen.getByTestId("threads-collapse-btn"));
    await waitFor(() => expect(screen.queryByTestId("threads-collapse-btn")).not.toBeInTheDocument());
    expect(uiStore.getState().sidebarCollapsed).toBe(true);

    const profileBtn = screen.getByTestId("rail-profile-btn");
    expect(profileBtn).toHaveAttribute("aria-label", "助手资料");
    fireEvent.click(profileBtn);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "助手资料" })).toBeInTheDocument());
  });
});
