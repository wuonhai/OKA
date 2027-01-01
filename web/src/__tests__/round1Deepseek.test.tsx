import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { issueSignedDownloadUrl } from "../api/http.ts";
import { ErrorBoundary } from "../App.tsx";
import { ChatComposer } from "../components/chat/ChatComposer.tsx";
import { ChatView } from "../components/chat/ChatView.tsx";
import { PreviewModal } from "../components/library/PreviewModal.tsx";
import { AdminSection } from "../components/settings/AdminSection.tsx";
import { formatShortQuota } from "../lib/utils.ts";
import { authStore } from "../store/authStore.ts";
import { chatStore, EMPTY_THREAD_DATA, MAIN_THREAD_ID } from "../store/chatStore.ts";
import { flushStreamDeltas, handleServerEvent, sendMessage } from "../store/index.ts";
import { settingsStore } from "../store/settingsStore.ts";
import { uiStore } from "../store/uiStore.ts";

describe("DeepSeek Round 1 E2E regression fixes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    uiStore.setState({ quotaBanner: null, toast: null, preview: null });
    chatStore.setState({
      activeThreadId: MAIN_THREAD_ID,
      awaitingReply: false,
      sending: false,
      byThread: { [MAIN_THREAD_ID]: { ...EMPTY_THREAD_DATA } },
      drafts: {},
    });
  });

  test("stream_delta auto-creates streaming assistant message and isolates thinking kind", async () => {
    await handleServerEvent({
      type: "stream_delta",
      payload: {
        messageId: "m_auto",
        threadId: MAIN_THREAD_ID,
        kind: "thinking",
        delta: "先推理第一步",
      },
    });
    await handleServerEvent({
      type: "stream_delta",
      payload: {
        messageId: "m_auto",
        threadId: MAIN_THREAD_ID,
        delta: "你好，",
      },
    });
    await handleServerEvent({
      type: "stream_delta",
      payload: {
        messageId: "m_auto",
        threadId: MAIN_THREAD_ID,
        delta: "世界！",
      },
    });
    flushStreamDeltas();

    const msgs = chatStore.getState().byThread[MAIN_THREAD_ID].messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].id).toBe("m_auto");
    expect(msgs[0].status).toBe("streaming");
    expect(msgs[0].thinking).toBe("先推理第一步");
    expect(msgs[0].blocks).toEqual([{ type: "text", markdown: "你好，世界！" }]);
  });

  test("usage.updated updates usage, quota, and clears quotaBanner when quota recovers", async () => {
    authStore.setState({
      connected: true,
      authInfo: {
        authenticated: true,
        username: "alice",
        role: "user",
        workspaceId: "ws_a",
        authMode: "account_hosted",
        modelConfigLocked: true,
        quota: { tokenLimit: 100, tokenUsed: 100, tokenRemaining: 0, unlimited: false },
      },
    });
    uiStore.setState({ quotaBanner: "当前账号额度已用尽，请联系管理员调整额度" });

    await handleServerEvent({
      type: "usage.updated",
      payload: {
        usage: {
          totalInputTokens: 1200,
          totalOutputTokens: 350,
          totalCacheReadTokens: 800,
          totalCostUsd: 0.0123,
        },
        quota: {
          tokenLimit: 5000,
          tokenUsed: 1550,
          tokenRemaining: 3450,
          unlimited: false,
          budgetUsdMicros: 5_000_000,
          spentUsdMicros: 12_300,
          remainingUsdMicros: 4_987_700,
        },
      },
    });

    expect(settingsStore.getState().usage.totalInputTokens).toBe(1200);
    expect(settingsStore.getState().usage.totalCostUsd).toBe(0.0123);
    expect(authStore.getState().authInfo?.quota?.tokenRemaining).toBe(3450);
    expect(uiStore.getState().quotaBanner).toBeNull();
  });

  test("402 QUOTA_EXCEEDED shows inline quota-exceeded-banner in ChatView", async () => {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json(
          {
            error: "Quota exceeded",
            code: "QUOTA_EXCEEDED",
            quota: { tokenLimit: 100, tokenUsed: 100, tokenRemaining: 0, unlimited: false },
          },
          402,
        ),
      ),
    );

    authStore.setState({
      connected: true,
      authMode: "account",
      token: "tok_a",
      baseUrl: "http://127.0.0.1:7788",
      authInfo: {
        authenticated: true,
        username: "alice",
        role: "user",
        workspaceId: "ws_a",
        authMode: "account_hosted",
        modelConfigLocked: true,
      },
    });

    const ok = await sendMessage("测试超额");
    expect(ok).toBe(false);
    expect(uiStore.getState().quotaBanner).toBe("当前账号额度已用尽，请联系管理员调整额度");

    render(<ChatView compact={false} />);
    expect(screen.getByTestId("quota-exceeded-banner")).toHaveTextContent("当前账号额度已用尽，请联系管理员调整额度");
  });

  test("AdminSection renders inline quota editor for non-owner and submits PATCH quota", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const users = [
      {
        id: "u_owner",
        username: "owner",
        role: "owner",
        enabled: true,
        workspaceId: "ws_owner",
        quota: { unlimited: true, tokenUsed: 10 },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "u_alice",
        username: "alice",
        role: "user",
        enabled: true,
        workspaceId: "ws_alice",
        quota: {
          unlimited: false,
          tokenLimit: 1000,
          tokenUsed: 1000,
          tokenRemaining: 0,
          budgetUsdMicros: 1_000_000,
          spentUsdMicros: 1_000_000,
          inputTokensUsed: 600,
          outputTokensUsed: 400,
          cacheReadTokensUsed: 200,
        },
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (url.endsWith("/v1/admin/users")) {
          return new Response(JSON.stringify(users), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("/v1/admin/users/u_alice/quota")) {
          users[1].quota.tokenLimit = 50000;
          users[1].quota.budgetUsdMicros = 2_500_000;
          return new Response(JSON.stringify(users[1]), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    authStore.setState({ connected: true, authMode: "account", baseUrl: "http://127.0.0.1:7788" });
    render(<AdminSection />);

    await waitFor(() => expect(screen.getByText("alice")).toBeInTheDocument());
    expect(screen.queryByTestId("admin-quota-btn-u_owner")).toBeNull();
    expect(screen.getByText(/输入 600 · 输出 400 · 缓存读取 200/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("admin-quota-btn-u_alice"));
    fireEvent.change(screen.getByTestId("quota-token-limit-input"), { target: { value: "50000" } });
    fireEvent.change(screen.getByTestId("quota-budget-usd-input"), { target: { value: "2.5" } });
    fireEvent.click(screen.getByText("保存"));

    await waitFor(() => {
      const patchCall = calls.find((c) => c.url.endsWith("/v1/admin/users/u_alice/quota"));
      expect(patchCall?.method).toBe("PATCH");
      expect(patchCall?.body).toEqual({ unlimited: false, tokenLimit: 50000, budgetUsd: 2.5 });
    });
  });

  test("issueSignedDownloadUrl sends kind and resourceId for artifact and upload paths", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
        return new Response(JSON.stringify({ ticket: "tk_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const ctx = { getBaseUrl: () => "http://127.0.0.1:7788", getToken: () => "tok" };

    const artUrl = await issueSignedDownloadUrl(ctx, "/v1/artifacts/art_123/download");
    expect(artUrl).toBe("http://127.0.0.1:7788/v1/artifacts/art_123/download?ticket=tk_1");
    expect(bodies[0]).toEqual({ path: "/v1/artifacts/art_123/download", kind: "artifact", resourceId: "art_123" });

    const upUrl = await issueSignedDownloadUrl(ctx, "/v1/uploads/up_456");
    expect(upUrl).toBe("http://127.0.0.1:7788/v1/uploads/up_456?ticket=tk_1");
    expect(bodies[1]).toEqual({ path: "/v1/uploads/up_456", kind: "upload", resourceId: "up_456" });
  });

  test("PreviewModal supports singular sheet, markdown text fallback, and preview-close", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <PreviewModal
        artifact={{ id: "a1", title: "data.xlsx", kind: "sheet", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 128, createdAt: 1 }}
        data={{
          artifactId: "a1",
          title: "data.xlsx",
          mode: "sheet_table",
          mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          sheet: { headers: ["列A", "列B"], rows: [["值1", "值2"]] },
        }}
        onClose={onClose}
      />,
    );
    expect(screen.getByText("列A")).toBeInTheDocument();
    expect(screen.getByText("值2")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("preview-close"));
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <PreviewModal
        artifact={{ id: "a2", title: "notes.md", kind: "file", mime: "text/markdown", size: 64, createdAt: 1 }}
        data={{
          artifactId: "a2",
          title: "notes.md",
          mode: "markdown",
          mime: "text/markdown",
          text: "# 标题回退",
        }}
        onClose={onClose}
      />,
    );
    expect(screen.getByText("标题回退")).toBeInTheDocument();
  });

  test("ChatComposer cancel quote button clears composer-quote-banner", () => {
    chatStore.setState({
      activeThreadId: MAIN_THREAD_ID,
      drafts: {
        [MAIN_THREAD_ID]: {
          text: "",
          files: [],
          contextRefs: [],
          replyTo: {
            id: "m_q",
            role: "assistant",
            status: "complete",
            createdAt: 1,
            blocks: [{ type: "text", markdown: "被引用消息内容" }],
          },
        },
      },
    });

    render(<ChatComposer onSend={() => {}} />);
    expect(screen.getByTestId("composer-quote-banner")).toHaveTextContent("被引用消息内容");
    fireEvent.click(screen.getByTestId("composer-quote-cancel"));
    expect(screen.queryByTestId("composer-quote-banner")).toBeNull();
  });

  test("ErrorBoundary catches child render error without blanking app", () => {
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    const Boom = () => {
      throw new Error("bad block");
    };
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByTestId("error-boundary")).toHaveTextContent("bad block");
    consoleErr.mockRestore();
  });

  test("formatShortQuota returns 余 0 when any limit in dual-limit quota is exhausted", () => {
    expect(
      formatShortQuota({
        unlimited: false,
        tokenLimit: 50000,
        tokenUsed: 50000,
        tokenRemaining: 0,
        budgetUsdMicros: 5_000_000,
        spentUsdMicros: 20_000,
        remainingUsdMicros: 4_980_000,
      }),
    ).toBe("余 0");
    expect(
      formatShortQuota({
        unlimited: false,
        tokenLimit: 50000,
        tokenUsed: 1000,
        tokenRemaining: 49000,
        budgetUsdMicros: 5_000_000,
        spentUsdMicros: 5_000_000,
        remainingUsdMicros: 0,
      }),
    ).toBe("余 0");
    expect(
      formatShortQuota({
        unlimited: false,
        tokenLimit: 50000,
        tokenUsed: 1000,
        tokenRemaining: 49000,
        remainingPercent: 0,
      }),
    ).toBe("余 0");
    expect(
      formatShortQuota({
        unlimited: true,
        tokenUsed: 50000,
        tokenRemaining: 0,
        remainingUsdMicros: 0,
      }),
    ).toBe("无限额度");
    expect(
      formatShortQuota({
        unlimited: false,
        tokenLimit: 50000,
        tokenUsed: 1000,
        tokenRemaining: 49000,
        budgetUsdMicros: 5_000_000,
        spentUsdMicros: 20_000,
        remainingUsdMicros: 4_980_000,
      }),
    ).toBe("余 $4.98");
  });

  test("ChatView renders pending decision tray even when no message has decision_ref", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (url.includes("/v1/chat/snapshot")) {
          return new Response(
            JSON.stringify({ messages: [], tasks: [], decisions: [], inbox: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    authStore.setState({ connected: true, authMode: "account", token: "tok_a", baseUrl: "http://127.0.0.1:7788" });
    chatStore.setState({
      activeThreadId: MAIN_THREAD_ID,
      byThread: {
        [MAIN_THREAD_ID]: {
          messages: [
            {
              id: "m_plain",
              role: "assistant",
              status: "streaming",
              createdAt: 1,
              blocks: [{ type: "text", markdown: "正在请求修改文件权限…" }],
            },
          ],
          tasks: [],
          inbox: [],
          decisions: [
            {
              decisionId: "dec_orphan",
              kind: "approval",
              status: "pending",
              title: "修改 src/main.ts",
              body: "需要确认写入权限",
              allowCustomInput: false,
              options: [
                { id: "approve_session", label: "本会话允许修改文件（推荐）" },
                { id: "reject", label: "拒绝" },
              ],
              createdAt: 2,
            },
          ],
        },
      },
    });

    render(<ChatView compact={false} />);
    expect(screen.getByTestId("pending-decisions-tray")).toBeInTheDocument();
    expect(screen.getByTestId("decision-card-dec_orphan")).toBeInTheDocument();

    fireEvent.click(screen.getByText("本会话允许修改文件（推荐）"));
    await waitFor(() => {
      const resolveCall = calls.find((c) => c.url.endsWith("/v1/decisions/dec_orphan/resolve"));
      expect(resolveCall?.method).toBe("POST");
      expect(resolveCall?.body).toEqual({ optionId: "approve_session" });
    });
  });
});
