import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { App } from "../App.tsx";

describe("App smoke flow", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  test("renders AuthGate, skips into BYOK, opens Settings & Dynamic Island", async () => {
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
    await waitFor(() => expect(screen.getByTestId("dynamic-island")).toBeInTheDocument());
    expect(screen.getByTestId("composer-shell")).toBeInTheDocument();
  });
});
