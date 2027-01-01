import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ChannelsSection } from "../components/settings/ChannelsSection.tsx";
import { authStore, EMPTY_BOOTSTRAP } from "../store/authStore.ts";
import { chatStore } from "../store/chatStore.ts";
import { pollChannelQr, toggleChannel, toggleConnector, toggleSkill } from "../store/index.ts";
import { settingsStore } from "../store/settingsStore.ts";

describe("ChannelsSection (Feishu Card 2.0 + Personal WeChat #code)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("binds Feishu via mock QR, previews/clicks card, and runs WeChat disambiguation", async () => {
    let feishuBound = false;
    let wechatBound = false;
    let wxCodes = [
      { code: "#A1", decision_id: "d1", title: "清理归档", prompt: "回复 #A1 同意", expires_at_ms: Date.now() + 60_000 },
      { code: "#A2", decision_id: "d2", title: "发送周报", prompt: "回复 #A2 同意", expires_at_ms: Date.now() + 60_000 },
    ];
    let feishuResolved = false;

    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};

        if (url.endsWith("/v1/channels")) {
          return json([
            {
              id: "feishu",
              provider: "feishu",
              name: "飞书",
              enabled: true,
              connected: feishuBound,
              status: feishuBound ? "online" : "disconnected",
              boundDisplayName: feishuBound ? "飞书测试号" : undefined,
              emojiAckEnabled: false,
              mode: "mock",
            },
            {
              id: "wechat",
              provider: "wechat",
              name: "个人微信",
              enabled: true,
              connected: wechatBound,
              status: wechatBound ? "online" : "disconnected",
              boundDisplayName: wechatBound ? "微信测试号" : undefined,
              emojiAckEnabled: false,
              mode: "mock",
            },
          ]);
        }
        if (url.endsWith("/v1/channels/feishu/qr/start")) {
          return json({ sessionId: "fs1", provider: "feishu", qrPayload: "oka://fs/1", expiresAtMs: Date.now() + 60_000, mode: "mock" });
        }
        if (url.endsWith("/v1/channels/feishu/qr/fs1")) {
          return json({ sessionId: "fs1", provider: "feishu", status: feishuBound ? "confirmed" : "scanned", expiresAtMs: Date.now() + 60_000 });
        }
        if (url.endsWith("/v1/channels/mock/feishu/simulate")) {
          if (body.action === "confirm") feishuBound = true;
          if (body.action === "feishu_card_click") feishuResolved = true;
          return json({
            ok: true,
            card: { decision_id: "d_fs", resolved: feishuResolved, resolution_label: feishuResolved ? "已同意" : null, card_json: { schema: "2.0" } },
          });
        }
        if (url.endsWith("/v1/channels/wechat/qr/start")) {
          return json({ sessionId: "wx1", provider: "wechat", qrPayload: "oka://wx/1", expiresAtMs: Date.now() + 60_000, mode: "mock" });
        }
        if (url.endsWith("/v1/channels/wechat/qr/wx1")) {
          return json({ sessionId: "wx1", provider: "wechat", status: wechatBound ? "confirmed" : "pending", expiresAtMs: Date.now() + 60_000 });
        }
        if (url.endsWith("/v1/channels/mock/wechat/simulate")) {
          if (body.action === "confirm") {
            wechatBound = true;
            return json({ ok: true });
          }
          if (body.action === "list_wechat_codes") return json({ ok: true, pendingCodes: wxCodes });
          if (body.action === "wechat_text_reply" && body.text === "同意") {
            return json({ ok: false, status: "disambiguation_required", reply: "有 2 条待确认，请指定 #A1 或 #A2", pendingCodes: wxCodes });
          }
          if (body.action === "wechat_text_reply" && body.text === "#A1 同意") {
            wxCodes = wxCodes.slice(1);
            return json({ ok: true, reply: "#A1 已同意 · 已同步至 oka。", pendingCodes: wxCodes });
          }
        }
        return json({});
      }),
    );

    authStore.setState({
      connected: true,
      authMode: "account",
      baseUrl: "http://127.0.0.1:7788",
      bootstrap: { ...EMPTY_BOOTSTRAP, debugMode: true },
    });
    chatStore.setState({
      activeThreadId: "main",
      byThread: {
        main: {
          messages: [],
          tasks: [],
          inbox: [],
          decisions: [
            {
              decisionId: "d_fs",
              kind: "approval",
              status: "pending",
              title: "删除旧文件",
              body: "清理 12 个文件",
              allowCustomInput: false,
              options: [{ id: "approve", label: "同意执行" }],
              createdAt: 1,
            },
          ],
        },
      },
    });
    settingsStore.setState({
      channels: [
        { id: "feishu", provider: "feishu", name: "飞书", enabled: true, connected: false, status: "disconnected", emojiAckEnabled: false, mode: "mock" },
        { id: "wechat", provider: "wechat", name: "个人微信", enabled: true, connected: false, status: "disconnected", emojiAckEnabled: false, mode: "mock" },
      ],
      channelQrPayloads: {},
      channelQrSessions: {},
    });

    render(<ChannelsSection />);

    // Feishu bind & card click
    fireEvent.click(screen.getByText("扫码绑定飞书"));
    await waitFor(() => expect(screen.getByTestId("channel-qr-feishu")).toBeInTheDocument());
    fireEvent.click(screen.getAllByText("模拟确认绑定")[0]);
    await waitFor(() => expect(screen.getByText(/已绑定：飞书测试号/)).toBeInTheDocument());
    fireEvent.click(screen.getByText("卡片点击：同意执行"));
    await waitFor(() => expect(screen.getByText(/已处理（已同意）/)).toBeInTheDocument());

    // WeChat bind & disambiguation
    fireEvent.click(screen.getByText("扫码绑定微信"));
    await waitFor(() => expect(screen.getByTestId("channel-qr-wechat")).toBeInTheDocument());
    fireEvent.click(screen.getByText("模拟确认绑定"));
    await waitFor(() => expect(screen.getByText(/已绑定：微信测试号/)).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("wechat-mock-reply-input"), { target: { value: "同意" } });
    fireEvent.click(screen.getByText("发送模拟微信回复"));
    await waitFor(() => expect(screen.getByText(/有 2 条待确认/)).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("wechat-mock-reply-input"), { target: { value: "#A1 同意" } });
    fireEvent.click(screen.getByText("发送模拟微信回复"));
    await waitFor(() => expect(screen.getByText(/#A1 已同意/)).toBeInTheDocument());
  });

  test("handles array toggleChannel response, partial connector/skill merges, and bound QR status", async () => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    const syncedChannels = [
      {
        id: "feishu",
        provider: "feishu",
        name: "飞书",
        enabled: false,
        connected: false,
        status: "bound",
        boundDisplayName: "飞书绑定号",
        emojiAckEnabled: false,
        mode: "mock",
      },
      {
        id: "wechat",
        provider: "wechat",
        name: "个人微信",
        enabled: true,
        connected: false,
        status: "bound",
        boundDisplayName: "微信绑定号",
        emojiAckEnabled: false,
        mode: "mock",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/channels/feishu/toggle")) return json(syncedChannels);
      if (url.endsWith("/v1/connectors/c1/toggle")) return json({ id: "c1", enabled: false });
      if (url.endsWith("/v1/skills/s1/toggle")) return json({ id: "s1", enabled: false });
      if (url.endsWith("/v1/channels/feishu/qr/fs_bound")) {
        return json({ sessionId: "fs_bound", provider: "feishu", status: "bound", expiresAtMs: Date.now() + 60_000 });
      }
      if (url.endsWith("/v1/channels")) return json(syncedChannels);
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    authStore.setState({
      connected: true,
      authMode: "account",
      baseUrl: "http://127.0.0.1:7788",
      bootstrap: { ...EMPTY_BOOTSTRAP, debugMode: true },
    });
    settingsStore.setState({
      channels: [
        { id: "feishu", provider: "feishu", name: "飞书", enabled: true, connected: false, status: "disconnected", emojiAckEnabled: false, mode: "mock" },
        { id: "wechat", provider: "wechat", name: "个人微信", enabled: true, connected: false, status: "disconnected", emojiAckEnabled: false, mode: "mock" },
      ],
      connectors: [
        {
          id: "c1",
          title: "GitHub MCP",
          description: "Repo tools",
          transport: "mcp_http",
          includeInPrompt: true,
          requireAuth: false,
          enabled: true,
          connected: true,
          aliases: [],
          allowedDomains: [],
          onlyReviewedTools: false,
          reviewedTools: [],
          methodPolicies: {},
          source: "market",
        },
      ],
      skills: [{ id: "s1", name: "deploy", description: "Deploy helper", enabled: true }],
      channelQrPayloads: {
        feishu: { sessionId: "fs_bound", provider: "feishu", qrPayload: "oka://fs/b", expiresAtMs: Date.now() + 60_000, mode: "mock" },
      },
      channelQrSessions: {
        feishu: { sessionId: "fs_bound", provider: "feishu", status: "scanned", expiresAtMs: Date.now() + 60_000 },
      },
    });

    await toggleChannel("feishu");
    expect(settingsStore.getState().channels).toHaveLength(2);
    expect(settingsStore.getState().channels.find((c) => c.id === "feishu")?.enabled).toBe(false);
    expect(settingsStore.getState().channels.find((c) => c.id === "wechat")?.enabled).toBe(true);

    await toggleConnector("c1");
    expect(settingsStore.getState().connectors[0]).toMatchObject({
      id: "c1",
      title: "GitHub MCP",
      description: "Repo tools",
      enabled: false,
    });

    await toggleSkill("s1");
    expect(settingsStore.getState().skills[0]).toMatchObject({
      id: "s1",
      name: "deploy",
      description: "Deploy helper",
      enabled: false,
    });

    await pollChannelQr("feishu", "fs_bound");
    expect(settingsStore.getState().channelQrSessions.feishu?.status).toBe("bound");
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/v1/channels"))).toBe(true);

    render(<ChannelsSection />);
    expect(screen.queryByTestId("channel-qr-feishu")).toBeNull();
    expect(screen.getByTestId("channel-status-feishu")).toHaveTextContent("已连接");
    expect(screen.getByTestId("feishu-mock-panel")).toBeInTheDocument();
    expect(screen.getByTestId("wechat-mock-panel")).toBeInTheDocument();
  });

  test("release mode hides mock controls and filters out web pseudo-channel", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ mode: "live", mockAllowed: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    authStore.setState({
      connected: true,
      authMode: "account",
      baseUrl: "http://127.0.0.1:7788",
      bootstrap: { ...EMPTY_BOOTSTRAP, debugMode: false },
    });
    settingsStore.setState({
      channels: [
        { id: "feishu", provider: "feishu", name: "飞书", enabled: true, connected: true, status: "online", boundDisplayName: "飞书号", mode: "mock", emojiAckEnabled: false },
        { id: "wechat", provider: "wechat", name: "个人微信", enabled: true, connected: true, status: "online", boundDisplayName: "微信号", mode: "mock", emojiAckEnabled: false },
        { id: "web", provider: "web", name: "Web 聊天", enabled: true, connected: true, status: "online", emojiAckEnabled: false },
      ],
      channelQrPayloads: {},
      channelQrSessions: {},
    });

    render(<ChannelsSection />);
    expect(screen.queryByText("本地模拟")).not.toBeInTheDocument();
    expect(screen.queryByText("真实接入")).not.toBeInTheDocument();
    expect(screen.queryByTestId("feishu-mock-panel")).not.toBeInTheDocument();
    expect(screen.queryByTestId("wechat-mock-panel")).not.toBeInTheDocument();
    expect(screen.queryByText("其他渠道")).not.toBeInTheDocument();
    expect(screen.queryByText("Web 聊天")).not.toBeInTheDocument();
  });
});
