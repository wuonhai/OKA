import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MessageItem } from "../components/chat/MessageItem.tsx";
import { PreviewModal } from "../components/library/PreviewModal.tsx";
import { ChannelsSection } from "../components/settings/ChannelsSection.tsx";
import { SandboxSection } from "../components/settings/PolicySection.tsx";
import { SkillsSection } from "../components/settings/SkillsSection.tsx";
import { authStore } from "../store/authStore.ts";
import { chatStore, EMPTY_THREAD_DATA, MAIN_THREAD_ID } from "../store/chatStore.ts";
import { isQuotaAvailable } from "../store/index.ts";
import { settingsStore } from "../store/settingsStore.ts";

describe("Four Pillars frontend upgrades", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test("SandboxSection renders status card, switches engine, and displays self-test checks", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (url.endsWith("/v1/sandbox/status")) {
          return json({
            os: "windows",
            arch: "amd64",
            activeBackend: "restricted_job_object",
            nodeAvailable: true,
            nodeVersion: "v26.12.1",
            pythonAvailable: true,
            pythonVersion: "3.13.0",
            secretEnvRedacted: true,
            bwrapHint: "Linux 环境可安装 bubblewrap 获得完整命名空间隔离",
          });
        }
        if (url.endsWith("/v1/sandbox/policy")) {
          return json(init?.body ? JSON.parse(String(init.body)) : {});
        }
        if (url.endsWith("/v1/sandbox/test")) {
          return json({
            ok: true,
            durationMs: 42,
            checks: [
              { name: "workspace_exec", ok: true, detail: "脚本执行正常", durationMs: 18 },
              { name: "secret_env_isolation", ok: true, detail: "密钥变量已剥离", durationMs: 12 },
              { name: "network_policy", ok: true, detail: "策略校验通过", durationMs: 12 },
            ],
          });
        }
        return json({});
      }),
    );

    authStore.setState({ connected: true, authMode: "account", baseUrl: "http://127.0.0.1:7788" });
    settingsStore.setState({
      sandbox: { backend: "auto", denyNetwork: false, autoSnapshotBeforeWrite: true, approvalMode: "ask_unsafe" },
    });

    render(<SandboxSection />);
    await waitFor(() => expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("windows / amd64"));
    expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("restricted_job_object");
    expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("v26.12.1");
    expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("3.13.0");
    expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("bubblewrap");

    fireEvent.click(screen.getByTestId("sandbox-backend-select"));
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: /restricted/ }));
    await waitFor(() => {
      const putCall = calls.find((c) => c.url.endsWith("/v1/sandbox/policy") && c.method === "PUT");
      expect(putCall?.body).toMatchObject({ backend: "restricted" });
    });

    fireEvent.click(screen.getByTestId("sandbox-self-test"));
    await waitFor(() => expect(screen.getByTestId("sandbox-test-results")).toBeInTheDocument());
    expect(screen.getByTestId("sandbox-test-results")).toHaveTextContent("workspace_exec");
    expect(screen.getByTestId("sandbox-test-results")).toHaveTextContent("secret_env_isolation");
    expect(screen.getByTestId("sandbox-test-results")).toHaveTextContent("network_policy");
    expect(screen.getByTestId("sandbox-test-results")).toHaveTextContent("42 ms");
  });

  test("ChannelsSection renders real QR img, bindCode, Feishu config panel, and mock inbound chat", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (url.endsWith("/v1/channels/feishu/config")) {
          if (init?.method === "PUT") {
            return json({ provider: "feishu", mode: "mock", appId: "cli_123", hasAppSecret: true, domain: "lark" });
          }
          return json({ provider: "feishu", mode: "mock", appId: "", hasAppSecret: true, domain: "feishu" });
        }
        if (url.endsWith("/v1/channels/wechat/config")) {
          return json({ provider: "wechat", mode: "live", configured: true });
        }
        if (url.endsWith("/v1/channels")) {
          return json(settingsStore.getState().channels);
        }
        if (url.endsWith("/v1/channels/mock/feishu/simulate")) {
          return json({ ok: true, reply: "已投递至主会话" });
        }
        return json({});
      }),
    );

    authStore.setState({
      connected: true,
      authMode: "account",
      baseUrl: "http://127.0.0.1:7788",
      bootstrap: {
        version: "2.0.0",
        serverMode: "server",
        authMode: "account_hosted",
        capabilities: { multiUser: true, localCua: false, localFsWatcher: false },
        profile: { userName: "你", assistantName: "oka", communicationStyle: "", onboardingCompleted: true },
        role: "owner",
        debugMode: true,
      },
    });
    chatStore.setState({
      activeThreadId: MAIN_THREAD_ID,
      byThread: { [MAIN_THREAD_ID]: { ...EMPTY_THREAD_DATA } },
    });
    settingsStore.setState({
      channels: [
        { id: "feishu", provider: "feishu", name: "飞书", enabled: true, connected: true, status: "online", boundDisplayName: "飞书号", mode: "mock", emojiAckEnabled: false },
        { id: "wechat", provider: "wechat", name: "个人微信", enabled: true, connected: false, status: "disconnected", mode: "live", emojiAckEnabled: false },
      ],
      channelQrPayloads: {
        wechat: {
          sessionId: "wx_live_1",
          provider: "wechat",
          qrPayload: "https://ilink.example/qr",
          qrImageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
          bindCode: "OKA-8899",
          bindInstruction: "扫码后回复 绑定 OKA-8899",
          expiresAtMs: Date.now() + 60_000,
          mode: "live",
        },
      },
      channelQrSessions: {
        wechat: { sessionId: "wx_live_1", provider: "wechat", status: "pending", expiresAtMs: Date.now() + 60_000 },
      },
    });

    render(<ChannelsSection />);
    expect(screen.getByTestId("channel-qr-img")).toHaveAttribute("src", "data:image/png;base64,iVBORw0KGgo=");
    expect(screen.getByTestId("channel-bind-code")).toHaveTextContent("OKA-8899");
    fireEvent.click(screen.getByText("复制绑定指令"));
    expect(writeText).toHaveBeenCalledWith("扫码后回复 绑定 OKA-8899");
    expect(screen.getByText("微信 iLink 实连")).toBeInTheDocument();

    fireEvent.click(screen.getByText("飞书应用凭证配置"));
    await waitFor(() => expect(screen.getByTestId("feishu-config-panel")).toBeInTheDocument());
    expect(screen.getByTestId("feishu-app-secret-input")).toHaveAttribute("placeholder", "已保存密钥（留空保持不变）");
    fireEvent.change(screen.getByTestId("feishu-app-id-input"), { target: { value: "cli_123" } });
    fireEvent.change(screen.getByTestId("feishu-app-secret-input"), { target: { value: "sec_xyz" } });
    fireEvent.click(screen.getByTestId("feishu-domain-select"));
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: /lark/i }));
    fireEvent.click(screen.getByText("保存配置"));
    await waitFor(() => {
      const putCfg = calls.find((c) => c.url.endsWith("/v1/channels/feishu/config") && c.method === "PUT");
      expect(putCfg?.body).toEqual({ appId: "cli_123", appSecret: "sec_xyz", domain: "lark" });
    });

    fireEvent.change(screen.getByTestId("channel-mock-chat-input-feishu"), { target: { value: "你好助手" } });
    fireEvent.click(screen.getByText("发送模拟对话"));
    await waitFor(() => {
      const simCall = calls.find((c) => c.url.endsWith("/v1/channels/mock/feishu/simulate"));
      expect(simCall?.body).toEqual({ action: "simulate_inbound_chat", text: "你好助手" });
      expect(screen.getByText("已投递至主会话")).toBeInTheDocument();
    });
  });

  test("PreviewModal supports TXT lines, CSV stats/export, MD toggle, DOCX paper, copy, and Blob save", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const createObjectURL = vi.fn(() => "blob:mock-1");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/v1/auth/download-ticket")) {
          return new Response(JSON.stringify({ ticket: "tk_save" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(new Blob(["hello"], { type: "text/plain" }), { status: 200 });
      }),
    );
    authStore.setState({ connected: true, authMode: "account", token: "tok", baseUrl: "http://127.0.0.1:7788" });

    const onClose = vi.fn();
    const { rerender } = render(
      <PreviewModal
        artifact={{ id: "a_txt", title: "readme.txt", kind: "file", mime: "text/plain", size: 20, createdAt: 1 }}
        data={{ artifactId: "a_txt", title: "readme.txt", mode: "text", mime: "text/plain", text: "第一行\n第二行\n第三行" }}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId("preview-txt-lines")).toHaveTextContent("共 3 行");
    fireEvent.click(screen.getByTestId("preview-copy"));
    expect(writeText).toHaveBeenCalledWith("第一行\n第二行\n第三行");
    fireEvent.click(screen.getByTestId("preview-download"));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(clickSpy).toHaveBeenCalled();

    rerender(
      <PreviewModal
        artifact={{ id: "a_csv", title: "sales.csv", kind: "sheet", mime: "text/csv", size: 64, createdAt: 1 }}
        data={{
          artifactId: "a_csv",
          title: "sales.csv",
          mode: "sheet_table",
          mime: "text/csv",
          sheet: { headers: ["城市", "销售额"], rows: [["北京", "100"], ["上海", "200"]] },
        }}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId("preview-sheet-stats")).toHaveTextContent("共 2 行 · 2 列");
    expect(screen.getByTestId("preview-export-csv")).toBeInTheDocument();

    rerender(
      <PreviewModal
        artifact={{ id: "a_md", title: "doc.md", kind: "file", mime: "text/markdown", size: 32, createdAt: 1 }}
        data={{ artifactId: "a_md", title: "doc.md", mode: "markdown", mime: "text/markdown", markdown: "# 标题" }}
        onClose={onClose}
      />,
    );
    expect(screen.getByText("标题")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("preview-md-toggle"));
    expect(screen.getByText("# 标题")).toBeInTheDocument();

    rerender(
      <PreviewModal
        artifact={{ id: "a_docx", title: "report.docx", kind: "file", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 1200, createdAt: 1 }}
        data={{ artifactId: "a_docx", title: "report.docx", mode: "text", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", text: "第一段正文内容。\n\n第二段正文内容。" }}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId("preview-docx-paper")).toHaveTextContent("第一段正文内容。");
    expect(screen.getByTestId("preview-docx-paper")).toHaveTextContent("第二段正文内容。");
  });

  test("MessageItem renders artifact-quick-save and triggers Blob download without opening preview", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/download-ticket")) {
        return new Response(JSON.stringify({ ticket: "tk_q" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(new Blob(["abc"], { type: "text/plain" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const createObjectURL = vi.fn(() => "blob:quick-1");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    authStore.setState({ connected: true, authMode: "account", token: "tok", baseUrl: "http://127.0.0.1:7788" });

    render(
      <MessageItem
        msg={{
          id: "m_art",
          role: "assistant",
          status: "complete",
          createdAt: 1,
          blocks: [
            {
              type: "artifact",
              artifact_id: "art_99",
              title: "summary.txt",
              kind: "file",
              mime: "text/plain",
              size: 128,
            },
          ],
        }}
        decisions={[]}
        artifacts={[]}
        showTime={false}
        highlighted={false}
        onQuote={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("artifact-quick-save"));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/v1/auth/download-ticket"))).toBe(true);
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/v1/artifacts/art_99/preview"))).toBe(false);
    });
  });

  test("isQuotaAvailable returns false when any dual-limit quota is exhausted", () => {
    expect(
      isQuotaAvailable({
        unlimited: false,
        tokenLimit: 50000,
        tokenUsed: 50000,
        tokenRemaining: 0,
        budgetUsdMicros: 5_000_000,
        spentUsdMicros: 20_000,
        remainingUsdMicros: 4_980_000,
      }),
    ).toBe(false);
    expect(
      isQuotaAvailable({
        unlimited: false,
        tokenLimit: 50000,
        tokenUsed: 1000,
        tokenRemaining: 49000,
        budgetUsdMicros: 5_000_000,
        spentUsdMicros: 5_000_000,
        remainingUsdMicros: 0,
      }),
    ).toBe(false);
    expect(
      isQuotaAvailable({
        unlimited: false,
        tokenLimit: 50000,
        tokenUsed: 1000,
        tokenRemaining: 49000,
        remainingPercent: 0,
      }),
    ).toBe(false);
    expect(
      isQuotaAvailable({
        unlimited: true,
        tokenUsed: 50000,
        tokenRemaining: 0,
        remainingUsdMicros: 0,
      }),
    ).toBe(true);
    expect(
      isQuotaAvailable({
        unlimited: false,
        tokenLimit: 50000,
        tokenUsed: 1000,
        tokenRemaining: 49000,
        budgetUsdMicros: 5_000_000,
        spentUsdMicros: 20_000,
        remainingUsdMicros: 4_980_000,
      }),
    ).toBe(true);
  });

  test("SkillsSection saves custom Chinese skill with ASCII slug name and Chinese title", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const savedSkills: Array<Record<string, unknown>> = [];
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ url, method: init?.method, body });
        if (url.endsWith("/v1/skills") && init?.method === "POST") {
          savedSkills.push({ ...body, source: "custom" });
          return json({ ...body, source: "custom" });
        }
        if (url.endsWith("/v1/skills")) return json(savedSkills);
        return json({});
      }),
    );

    authStore.setState({ connected: true, authMode: "account", baseUrl: "http://127.0.0.1:7788" });
    settingsStore.setState({ skills: [] });

    render(<SkillsSection />);
    fireEvent.click(screen.getByText("新建技能"));
    fireEvent.change(screen.getByPlaceholderText("ID（英文/连字符）"), { target: { value: "cn-report" } });
    fireEvent.change(screen.getByPlaceholderText("技能名称"), { target: { value: "中文周报技能" } });
    fireEvent.click(screen.getByText("保存"));

    await waitFor(() => {
      const postCall = calls.find((c) => c.url.endsWith("/v1/skills") && c.method === "POST");
      expect(postCall?.body).toMatchObject({
        id: "cn-report",
        name: "cn-report",
        title: "中文周报技能",
        description: "中文周报技能",
        category: "custom",
        includeInPrompt: true,
        enabled: true,
      });
    });
    await waitFor(() => {
      expect(screen.getAllByText("中文周报技能")).toHaveLength(2);
      expect(screen.getByRole("switch", { name: "中文周报技能" })).toBeInTheDocument();
    });
  });

  test("SandboxSection displays effectiveBackend, envSanitized, and networkIsolation from backend status", async () => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/v1/sandbox/status")) {
          return json({
            os: "windows",
            arch: "amd64",
            effectiveBackend: "restricted_job_object",
            configuredBackend: "auto",
            envSanitized: true,
            networkIsolation: "policy_enforced",
            goAvailable: true,
            goVersion: "go1.24.1",
            goPath: "C:\\Go\\bin\\go.exe",
          });
        }
        return json({});
      }),
    );

    authStore.setState({ connected: true, authMode: "account", baseUrl: "http://127.0.0.1:7788" });
    settingsStore.setState({
      sandbox: { backend: "auto", denyNetwork: false, autoSnapshotBeforeWrite: true, approvalMode: "ask_unsafe" },
    });

    render(<SandboxSection />);
    await waitFor(() =>
      expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent(
        "restricted_job_object（Windows 受限沙箱）",
      ),
    );
    expect(screen.getByTestId("sandbox-status-card")).not.toHaveTextContent("auto（自动推荐）");
    expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("已启用脱敏隔离");
    expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("policy_enforced");
    expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("Go 运行时");
    expect(screen.getByTestId("sandbox-status-card")).toHaveTextContent("go1.24.1");
  });
});
