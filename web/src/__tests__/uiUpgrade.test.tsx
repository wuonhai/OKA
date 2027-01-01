import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React, { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ByokModelModal } from "../components/auth/ByokModelModal.tsx";
import { ChatComposer } from "../components/chat/ChatComposer.tsx";
import { MessageItem } from "../components/chat/MessageItem.tsx";
import { ChatHeader } from "../components/layout/ChatHeader.tsx";
import { SidebarRail } from "../components/layout/SidebarRail.tsx";
import { SearchModal } from "../components/search/SearchModal.tsx";
import { ConnectorsSection } from "../components/settings/ConnectorsSection.tsx";
import { SettingsModal } from "../components/settings/SettingsModal.tsx";
import { SkillsSection } from "../components/settings/SkillsSection.tsx";
import { SideChatModal } from "../components/threads/SideChatModal.tsx";
import { SidebarAccountBadge, ThreadsPanel } from "../components/threads/ThreadsPanel.tsx";
import { ModalShell } from "../design/controls.tsx";
import { GlassSelect } from "../design/Select.tsx";
import { authStore, getSettingsVisibility } from "../store/authStore.ts";
import { chatStore, EMPTY_THREAD_DATA, MAIN_THREAD_ID, patchDraft } from "../store/chatStore.ts";
import { sendMessage } from "../store/index.ts";
import { settingsStore } from "../store/settingsStore.ts";
import { uiStore } from "../store/uiStore.ts";
import { workspaceStore } from "../store/workspaceStore.ts";
import type { ChatMessage, ConnectorView, SkillView } from "../types/index.ts";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function pickGlassOption(testId: string, optionLabel: string | RegExp) {
  fireEvent.click(screen.getByTestId(testId));
  const listbox = screen.getByRole("listbox");
  fireEvent.click(within(listbox).getByRole("option", { name: optionLabel }));
}

describe("Frontend UI upgrade suite", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    chatStore.setState({
      activeThreadId: MAIN_THREAD_ID,
      threads: [],
      byThread: { [MAIN_THREAD_ID]: { ...EMPTY_THREAD_DATA } },
      jumpMessageId: null,
    });
    workspaceStore.setState({ artifacts: [], searchHits: [], searchQuery: "", searching: false });
    settingsStore.setState({ skills: [], connectors: [], marketItems: [], marketCategories: [], marketTotal: 0 });
    uiStore.setState({ preview: null, searchOpen: false, route: "chat", toast: null });
    authStore.setState({ connected: false });
  });

  test("ChatHeader returns null on desktop even when showMenu is true, renders mobile button when compact", () => {
    const { container, rerender } = render(
      <ChatHeader compact={false} showMenu onToggleThreads={() => {}} />,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("chat-header-pill")).not.toBeInTheDocument();

    rerender(<ChatHeader compact showMenu onToggleThreads={() => {}} />);
    expect(screen.queryByTestId("chat-header-pill")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "聊天列表" })).toBeInTheDocument();
  });

  test("SidebarRail avatar button opens ProfileDialog", () => {
    const onOpenProfile = vi.fn();
    render(
      <SidebarRail
        route="chat"
        chatVisible
        onNavigate={() => {}}
        onOpenSettings={() => {}}
        onOpenProfile={onOpenProfile}
      />,
    );
    const btn = screen.getByTestId("rail-profile-btn");
    expect(btn).toHaveAttribute("aria-label", "助手资料");
    fireEvent.click(btn);
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
  });

  test("sendMessage handles action='resolved' smoothly without stuck awaitingReply or optimistic bubble", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith("/v1/chat/send")) {
          return jsonResponse({ action: "resolved", decisionId: "dec_1" });
        }
        if (url.includes("/v1/chat/snapshot")) {
          return jsonResponse({ messages: [], tasks: [], decisions: [] });
        }
        return jsonResponse({});
      }),
    );

    authStore.setState({ connected: true, sseConnected: true });
    patchDraft(MAIN_THREAD_ID, (p) => ({ ...p, text: "本次对话允许" }));
    const ok = await sendMessage();
    expect(ok).toBe(true);
    expect(chatStore.getState().drafts[MAIN_THREAD_ID]?.text ?? "").toBe("");
    expect(chatStore.getState().awaitingReplyByThread[MAIN_THREAD_ID] ?? false).toBe(false);
    expect(chatStore.getState().byThread[MAIN_THREAD_ID]?.messages ?? []).toHaveLength(0);
    expect(urls.some((u) => u.includes("/v1/chat/snapshot"))).toBe(true);
    expect(uiStore.getState().toast).toBe("已提交确认");
    authStore.setState({ sseConnected: false });
  });

  test("MessageItem restores inline collapsible ToolDetails for thinking & tool_capsule", () => {
    const msg: ChatMessage = {
      id: "m_think_1",
      role: "assistant",
      status: "streaming",
      createdAt: Date.now(),
      thinking: "正在分析用户意图",
      blocks: [
        {
          type: "tool_capsule",
          tool_name: "web_search",
          label: "网页搜索",
          state: "running",
          detail: "oka rust kernel",
        },
      ],
    };
    render(
      <MessageItem
        msg={msg}
        decisions={[]}
        artifacts={[]}
        showTime={false}
        highlighted={false}
        onQuote={() => {}}
      />,
    );
    const toggle = screen.getByTestId("tool-details-toggle");
    expect(toggle).toHaveTextContent("网页搜索");
    expect(screen.queryByTestId("tool-details-panel")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    const panel = screen.getByTestId("tool-details-panel");
    expect(panel).toHaveTextContent("正在分析用户意图");
    expect(panel).toHaveTextContent("oka rust kernel");
  });

  test("MessageItem marks leftover running tool_capsule as 已中断 without spinning when stopped", () => {
    const msg: ChatMessage = {
      id: "m_stopped_1",
      role: "assistant",
      status: "stopped",
      createdAt: Date.now(),
      blocks: [
        {
          type: "tool_capsule",
          tool_name: "web_search",
          label: "网页搜索",
          state: "running",
          detail: "interrupted call",
        },
      ],
    };
    const { container } = render(
      <MessageItem
        msg={msg}
        decisions={[]}
        artifacts={[]}
        showTime={false}
        highlighted={false}
        onQuote={() => {}}
      />,
    );
    const toggle = screen.getByTestId("tool-details-toggle");
    expect(toggle).toHaveTextContent("已中断");
    expect(container.querySelector(".animate-spin")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByTestId("tool-details-panel")).toHaveTextContent("已中断");
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  test("ModalShell Escape closes only the topmost nested modal", () => {
    function NestedModals() {
      const [outer, setOuter] = useState(true);
      const [inner, setInner] = useState(true);
      return (
        <div>
          {outer ? (
            <ModalShell testId="outer-modal" label="outer" onClose={() => setOuter(false)}>
              <p>outer</p>
              {inner ? (
                <ModalShell testId="inner-modal" label="inner" onClose={() => setInner(false)}>
                  <p>inner</p>
                </ModalShell>
              ) : null}
            </ModalShell>
          ) : null}
        </div>
      );
    }
    render(<NestedModals />);
    expect(screen.getByTestId("outer-modal")).toBeInTheDocument();
    expect(screen.getByTestId("inner-modal")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("inner-modal")).not.toBeInTheDocument();
    expect(screen.getByTestId("outer-modal")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("outer-modal")).not.toBeInTheDocument();
  });

  test("ThreadsPanel filters threads and shows alertdialog confirm before deleting", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    authStore.setState({ connected: true });
    chatStore.setState({
      threads: [
        { id: "t1", title: "周报整理", updatedAt: Date.now() },
        { id: "t2", title: "代码审查", updatedAt: Date.now() - 1000 },
      ],
    });
    render(<ThreadsPanel />);
    fireEvent.change(screen.getByTestId("threads-search"), { target: { value: "周报" } });
    expect(screen.getByText("周报整理")).toBeInTheDocument();
    expect(screen.queryByText("代码审查")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("thread-delete-t1"));
    const dialog = screen.getByTestId("thread-delete-confirm");
    expect(dialog).toHaveAttribute("role", "alertdialog");
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId("thread-delete-confirm-btn"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  test("SearchModal opens preview when clicking a hit with resourceId", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v1/artifacts/art_42/preview")) {
        return jsonResponse({ artifactId: "art_42", title: "q4.md", mode: "markdown", mime: "text/markdown", markdown: "# Q4" });
      }
      return jsonResponse({ items: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    workspaceStore.setState({
      searchQuery: "q4",
      searchHits: [
        {
          type: "artifact",
          title: "q4.md",
          snippet: "第四季度总结",
          threadId: "main",
          resourceId: "art_42",
          updatedAt: Date.now(),
        },
      ],
    });
    render(<SearchModal onClose={() => {}} />);
    fireEvent.click(screen.getByText("q4.md"));
    await waitFor(() => expect(uiStore.getState().preview?.artifact.id).toBe("art_42"));
  });

  test("SkillsSection supports protectedPaths input and displays shield badge", async () => {
    const saved: { body: Record<string, unknown> | null } = { body: null };
    const skill: SkillView = {
      id: "safe-deploy",
      name: "safe-deploy",
      title: "安全发布",
      description: "检查生产配置",
      enabled: true,
      source: "custom",
      protectedPaths: ["config/prod.yaml", "scripts/"],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/skills") && init?.method === "POST") {
          saved.body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return jsonResponse({ ...skill, ...saved.body });
        }
        if (url.endsWith("/v1/skills")) return jsonResponse([skill]);
        return jsonResponse([]);
      }),
    );

    settingsStore.setState({ skills: [skill] });
    render(<SkillsSection />);
    expect(screen.getByTestId("skill-protected-badge")).toHaveTextContent("保护 2");

    fireEvent.click(screen.getByTestId("skill-create-btn"));
    fireEvent.change(screen.getByTestId("skill-id-input"), { target: { value: "guard-test" } });
    fireEvent.change(screen.getByTestId("skill-name-input"), { target: { value: "守卫技能" } });
    fireEvent.change(screen.getByTestId("skill-protected-paths-input"), { target: { value: ".env, secrets/" } });
    fireEvent.click(screen.getByTestId("skill-save-btn"));

    await waitFor(() => expect(saved.body).not.toBeNull());
    expect(saved.body?.protectedPaths).toEqual([".env", "secrets/"]);
  });

  test("ConnectorsSection shows read/write MCP policy selectors, tool chips, advanced overrides & probe import", async () => {
    const saved: { body: Record<string, unknown> | null } = { body: null };
    const connector: ConnectorView = {
      id: "github-mcp",
      title: "GitHub MCP",
      description: "代码仓库操作",
      transport: "mcp_http",
      endpoint: "https://example.com/mcp",
      includeInPrompt: true,
      requireAuth: false,
      enabled: true,
      connected: true,
      aliases: [],
      allowedDomains: [],
      onlyReviewedTools: false,
      reviewedTools: [],
      readPolicy: "allow",
      writePolicy: "ask",
      discoveredTools: [
        { name: "list_issues", access: "read" },
        { name: "delete_branch", access: "write", destructiveHint: true },
      ],
      methodPolicies: { "*": "ask" },
      source: "custom",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/connectors/github-mcp/test")) {
          return jsonResponse({
            ok: true,
            tools: [{ name: "create_pr", description: "创建 PR" }],
            toolMetas: [
              { name: "list_issues", access: "read" },
              { name: "create_pr", access: "write" },
              { name: "delete_branch", access: "write", destructiveHint: true },
            ],
          });
        }
        if (url.endsWith("/v1/connectors") && init?.method === "POST") {
          saved.body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return jsonResponse({ ...connector, ...saved.body });
        }
        if (url.endsWith("/v1/connectors")) return jsonResponse([connector]);
        return jsonResponse([]);
      }),
    );

    settingsStore.setState({ connectors: [connector] });
    render(<ConnectorsSection />);

    // Verify discoveredTools chips show 读 / 写 / 高危
    const chips = screen.getByTestId("connector-discovered-tools");
    expect(chips).toHaveTextContent("list_issues");
    expect(chips).toHaveTextContent("读");
    expect(chips).toHaveTextContent("delete_branch");
    expect(chips).toHaveTextContent("写");
    expect(chips).toHaveTextContent("高危");

    // Test probe updates toolMetas & opens policy editor
    fireEvent.click(screen.getByTestId("connector-test-github-mcp"));
    await waitFor(() => expect(screen.getByTestId("connector-discovered-tools")).toHaveTextContent("create_pr"));

    fireEvent.click(screen.getByTestId("connector-policy-toggle-github-mcp"));
    const editor = screen.getByTestId("connector-policy-editor-github-mcp");
    expect(editor).toHaveTextContent("readOnlyHint");

    pickGlassOption("connector-github-mcp-read-policy", /首次确认/);
    pickGlassOption("connector-github-mcp-write-policy", /禁止/);

    // Advanced single-tool override collapsed by default
    expect(screen.queryByTestId("connector-advanced-policies-github-mcp")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("connector-advanced-toggle-github-mcp"));
    expect(screen.getByTestId("connector-advanced-policies-github-mcp")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("connector-import-tools-github-mcp"));
    fireEvent.click(screen.getByTestId("connector-policy-save-github-mcp"));

    await waitFor(() => expect(saved.body).not.toBeNull());
    expect(saved.body?.readPolicy).toBe("ask");
    expect(saved.body?.writePolicy).toBe("deny");
    expect((saved.body?.methodPolicies as Record<string, string>)?.create_pr).toBe("ask");
  });

  test("ConnectorsSection market install modal submits readPolicy & writePolicy", async () => {
    const installed: { body: Record<string, unknown> | null } = { body: null };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/v1/market/connectors/install") && init?.method === "POST") {
          installed.body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return jsonResponse({ ok: true, message: "已安装", authFlow: "none", connector: { id: "notion", methodPolicies: {} } });
        }
        if (url.includes("/v1/market/connectors")) {
          return jsonResponse({
            categories: ["Productivity"],
            total: 1,
            items: [
              {
                id: "notion",
                title: "Notion MCP",
                description: "读写 Notion 页面",
                category: "Productivity",
                transport: "mcp_http",
                authFlow: "api_key",
                authHeader: "Authorization",
                authPrefix: "Bearer ",
                featured: true,
                installed: false,
                connected: false,
              },
            ],
          });
        }
        return jsonResponse([]);
      }),
    );

    render(<ConnectorsSection />);
    fireEvent.click(screen.getByText("连接器市场"));
    await waitFor(() => expect(screen.getByTestId("market-install-btn-notion")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("market-install-btn-notion"));
    const modal = screen.getByTestId("market-install-modal");
    expect(modal).toHaveTextContent("readOnlyHint");
    pickGlassOption("market-install-read-policy", /首次确认/);
    pickGlassOption("market-install-write-policy", /自动放行/);
    fireEvent.click(screen.getByTestId("market-install-btn"));

    await waitFor(() => expect(installed.body).not.toBeNull());
    expect(installed.body?.readPolicy).toBe("ask");
    expect(installed.body?.writePolicy).toBe("allow");
  });

  test("MessageItem removes all reaction UI even when msg.reactions is populated", () => {
    const msg: ChatMessage = {
      id: "m_no_react_1",
      role: "assistant",
      status: "complete",
      createdAt: Date.now(),
      blocks: [{ type: "text", markdown: "没有表情回应" }],
      reactions: [
        { emoji: "👍", count: 3, reactedByMe: true },
        { emoji: "❤️", count: 1, reactedByMe: false },
      ],
    };
    const { container } = render(
      <MessageItem
        msg={msg}
        decisions={[]}
        artifacts={[]}
        showTime={false}
        highlighted={false}
        onQuote={() => {}}
      />,
    );
    expect(container.textContent).not.toContain("👍");
    expect(container.textContent).not.toContain("❤️");
    expect(container.textContent).not.toContain("😂");
    expect(container.textContent).not.toContain("👎");
  });

  test("MessageItem quick-actions capsule copies text and shows 已复制, and invokes onQuote", () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onQuote = vi.fn();
    const msg: ChatMessage = {
      id: "m_quick_1",
      role: "assistant",
      status: "complete",
      createdAt: Date.now(),
      blocks: [{ type: "text", markdown: "测试快捷操作" }],
    };
    render(
      <MessageItem
        msg={msg}
        decisions={[]}
        artifacts={[]}
        showTime={false}
        highlighted={false}
        onQuote={onQuote}
      />,
    );
    const bar = screen.getByTestId("message-quick-actions");
    const copyBtn = within(bar).getByRole("button", { name: "复制" });
    const quoteBtn = within(bar).getByRole("button", { name: "引用" });
    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("测试快捷操作");
    expect(within(bar).getByRole("button", { name: "已复制" })).toBeInTheDocument();
    fireEvent.click(quoteBtn);
    expect(onQuote).toHaveBeenCalledWith(msg);
  });

  test("MessageItem right-click opens message-context-menu inside document.body portal without emojis", () => {
    const msg: ChatMessage = {
      id: "m_ctx_1",
      role: "assistant",
      status: "complete",
      createdAt: Date.now(),
      blocks: [{ type: "text", markdown: "右键测试消息" }],
    };
    const { container } = render(
      <MessageItem
        msg={msg}
        decisions={[]}
        artifacts={[]}
        showTime={false}
        highlighted={false}
        onQuote={() => {}}
      />,
    );
    const bubbleText = screen.getByText("右键测试消息");
    fireEvent.contextMenu(bubbleText, { clientX: 120, clientY: 160 });
    const menu = screen.getByTestId("message-context-menu");
    expect(menu.parentElement).toBe(document.body);
    expect(container.contains(menu)).toBe(false);
    expect(menu).toHaveTextContent("复制内容");
    expect(menu).toHaveTextContent("引用回复");
    expect(menu.textContent).not.toMatch(/[👍❤️😂👀⭐👎]/);
  });

  test("ChatComposer right-click opens composer-context-menu in portal and 全选 selects all text", () => {
    patchDraft(MAIN_THREAD_ID, (p) => ({ ...p, text: "hello oka composer" }));
    const { container } = render(<ChatComposer onSend={() => {}} />);
    const textarea = screen.getByTestId("composer") as HTMLTextAreaElement;
    fireEvent.contextMenu(textarea, { clientX: 100, clientY: 200 });
    const menu = screen.getByTestId("composer-context-menu");
    expect(menu.parentElement).toBe(document.body);
    expect(container.contains(menu)).toBe(false);
    expect(menu).toHaveTextContent("剪切");
    expect(menu).toHaveTextContent("复制");
    expect(menu).toHaveTextContent("粘贴");
    expect(menu).toHaveTextContent("全选");
    fireEvent.click(within(menu).getByRole("menuitem", { name: /全选/ }));
    expect(textarea.selectionStart).toBe(0);
    expect(textarea.selectionEnd).toBe("hello oka composer".length);
  });

  test("SidebarAccountBadge removes duplicate model switcher menu", () => {
    authStore.setState({ authMode: "byok", connected: true });
    render(<SidebarAccountBadge />);
    expect(screen.queryByTestId("sidebar-model-switcher")).not.toBeInTheDocument();
    expect(screen.queryByText("打开模型中心")).not.toBeInTheDocument();
    expect(screen.getByText("本地 BYOK 模式")).toBeInTheDocument();
  });

  test("SideChatModal filters, creates, confirms deletion & opens full history", async () => {
    chatStore.setState({
      threads: [
        { id: "s1", title: "数据库优化", updatedAt: Date.now() },
        { id: "s2", title: "视觉规范评审", updatedAt: Date.now() - 5000 },
      ],
    });
    uiStore.setState({ viewportWidth: 1280, sidebarCollapsed: true, sideChatOpen: true });

    render(<SideChatModal onClose={() => uiStore.setState({ sideChatOpen: false })} />);
    fireEvent.change(screen.getByTestId("side-chat-input"), { target: { value: "数据库" } });
    expect(screen.getByText("数据库优化")).toBeInTheDocument();
    expect(screen.queryByText("视觉规范评审")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("side-chat-delete-s1"));
    expect(screen.getByTestId("side-chat-delete-confirm")).toHaveAttribute("role", "alertdialog");
    fireEvent.click(screen.getByTestId("side-chat-delete-confirm-btn"));
    await waitFor(() => expect(chatStore.getState().threads.some((t) => t.id === "s1")).toBe(false));

    fireEvent.click(screen.getByTestId("open-full-history-btn"));
    expect(uiStore.getState().sidebarCollapsed).toBe(false);
    expect(uiStore.getState().sideChatOpen).toBe(false);
    expect(localStorage.getItem("oka.keepThreads")).toBeNull();
  });

  test("uiStore always initializes sidebarCollapsed=true and clears legacy oka.keepThreads", async () => {
    localStorage.setItem("oka.keepThreads", "true");
    vi.resetModules();
    const fresh = await import("../store/uiStore.ts");
    expect(fresh.uiStore.getState().sidebarCollapsed).toBe(true);
    expect(localStorage.getItem("oka.keepThreads")).toBeNull();
  });

  test("GlassSelect renders listbox in document.body portal and supports keyboard selection", () => {
    const onChange = vi.fn();
    const { container } = render(
      <GlassSelect
        testId="demo-glass-select"
        aria-label="测试选择"
        value="a"
        onChange={onChange}
        options={[
          { value: "a", label: "选项 A" },
          { value: "b", label: "选项 B" },
        ]}
      />,
    );
    const trigger = screen.getByTestId("demo-glass-select");
    fireEvent.click(trigger);
    const listbox = screen.getByRole("listbox");
    expect(listbox.parentElement).toBe(document.body);
    expect(container.contains(listbox)).toBe(false);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("b");
  });

  test("Escape inside open GlassSelect closes only the select and keeps parent ModalShell open", () => {
    const onCloseModal = vi.fn();
    render(
      <ModalShell testId="host-modal" label="host" onClose={onCloseModal}>
        <GlassSelect
          testId="nested-select"
          aria-label="嵌套下拉"
          value="a"
          onChange={() => {}}
          options={[
            { value: "a", label: "选项 A" },
            { value: "b", label: "选项 B" },
          ]}
        />
      </ModalShell>,
    );
    fireEvent.click(screen.getByTestId("nested-select"));
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.getByTestId("host-modal")).toBeInTheDocument();
    expect(onCloseModal).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseModal).toHaveBeenCalledTimes(1);
  });

  test("SettingsModal stratifies navigation across user / admin / owner / local_byok tiers", () => {
    const baseAuth = authStore.getState();
    const makeHosted = (role: "user" | "admin" | "owner") => ({
      ...baseAuth,
      connected: true,
      isEmbed: false,
      authMode: "account" as const,
      bootstrap: { ...baseAuth.bootstrap, authMode: "account_hosted" as const, role },
      authInfo: { authenticated: true, role, workspaceId: "ws1", authMode: "account_hosted" as const, modelConfigLocked: role !== "owner" },
    });

    const userVis = getSettingsVisibility(makeHosted("user"));
    expect(userVis.all.has("models")).toBe(false);
    expect(userVis.all.has("admin")).toBe(false);
    expect(userVis.all.has("vault")).toBe(false);
    expect(userVis.all.has("sandbox")).toBe(false);

    const adminVis = getSettingsVisibility(makeHosted("admin"));
    expect(adminVis.all.has("admin")).toBe(true);
    expect(adminVis.all.has("sandbox")).toBe(true);
    expect(adminVis.all.has("data")).toBe(true);
    expect(adminVis.all.has("models")).toBe(false);
    expect(adminVis.all.has("vault")).toBe(false);

    const ownerVis = getSettingsVisibility(makeHosted("owner"));
    expect(ownerVis.all.has("models")).toBe(true);
    expect(ownerVis.all.has("admin")).toBe(true);
    expect(ownerVis.all.has("vault")).toBe(true);
    expect(ownerVis.all.has("triage")).toBe(true);

    // local_byok shows collapsible 高级与系统
    authStore.setState({ authMode: "byok", authInfo: null, bootstrap: { ...baseAuth.bootstrap, authMode: "local_byok" } });
    render(<SettingsModal onClose={() => {}} />);
    expect(screen.getByTestId("settings-nav-models")).toBeInTheDocument();
    expect(screen.getByTestId("settings-advanced-toggle")).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByTestId("settings-advanced-toggle"));
    expect(screen.getByTestId("settings-advanced-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("settings-nav-sandbox")).toBeInTheDocument();
  });

  test("ConnectorsSection MCP import modal parses pasted config & imports selected servers", async () => {
    const parseBody: { body: Record<string, unknown> | null } = { body: null };
    const imported: { body: Record<string, unknown> | null } = { body: null };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/connectors/parse-mcp")) {
          parseBody.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse({
            servers: [
              {
                id: "fs",
                title: "Filesystem",
                transport: "mcp_stdio",
                command: "npx",
                args: ["-y", "server-fs"],
                hasSecret: true,
                conflict: false,
                summary: "npx -y server-fs",
                maskedEnvKeys: ["TOKEN"],
              },
            ],
          });
        }
        if (url.endsWith("/v1/connectors/import-mcp") && init?.method === "POST") {
          imported.body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return jsonResponse({ imported: [{ id: "fs", methodPolicies: {} }] });
        }
        if (url.endsWith("/v1/connectors")) return jsonResponse([]);
        return jsonResponse([]);
      }),
    );

    render(<ConnectorsSection />);
    fireEvent.click(screen.getByTestId("open-mcp-import-btn"));
    fireEvent.change(screen.getByTestId("mcp-paste-input"), { target: { value: '{"mcpServers":{"fs":{"command":"npx"}}}' } });
    await waitFor(() => expect(screen.getByTestId("mcp-parsed-list")).toHaveTextContent("Filesystem"));
    expect(parseBody.body?.raw).toBe('{"mcpServers":{"fs":{"command":"npx"}}}');
    expect(screen.getByTestId("mcp-parsed-list")).toHaveTextContent("含密钥");
    expect(screen.getByTestId("mcp-parsed-list")).toHaveTextContent("TOKEN=•••");
    fireEvent.click(screen.getByTestId("mcp-import-confirm-btn"));
    await waitFor(() => expect(imported.body).not.toBeNull());
    expect(imported.body?.raw).toBe('{"mcpServers":{"fs":{"command":"npx"}}}');
    expect(imported.body?.selectedIds).toEqual(["fs"]);
    expect(imported.body?.readPolicy).toBe("allow");
    expect(imported.body?.writePolicy).toBe("ask");
  });

  test("SkillsSection supports import modal and Kimi-style SkillDetailsView file tree", async () => {
    const importPayload: { body: Record<string, unknown> | null } = { body: null };
    const skill: SkillView = {
      id: "doc-helper",
      name: "doc-helper",
      title: "文档助手",
      description: "整理参考文档",
      enabled: true,
      source: "custom",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/skills/import") && init?.method === "POST") {
          importPayload.body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return jsonResponse({ ...skill, id: "new-skill", name: "new-skill", title: "导入技能", references: [] });
        }
        if (url.includes("/v1/skills/doc-helper/files/")) {
          return jsonResponse({ path: "references/guide.md", content: "# 参考指南内容", isMarkdown: true });
        }
        if (url.endsWith("/v1/skills/doc-helper")) {
          return jsonResponse({
            ...skill,
            category: "custom",
            includeInPrompt: true,
            aliases: [],
            manualMarkdown: "# 主手册",
            references: ["references/guide.md"],
          });
        }
        if (url.endsWith("/v1/skills")) return jsonResponse([skill]);
        return jsonResponse([]);
      }),
    );

    settingsStore.setState({ skills: [skill] });
    render(<SkillsSection />);

    // Open import modal and submit pasted SKILL.md
    fireEvent.click(screen.getByTestId("open-skill-import-btn"));
    fireEvent.change(screen.getByTestId("skill-import-md-input"), { target: { value: "---\nname: new-skill\n---\n# Hi" } });
    fireEvent.click(screen.getByTestId("skill-import-confirm-btn"));
    await waitFor(() => expect(importPayload.body?.rawMarkdown).toContain("new-skill"));
    expect(importPayload.body?.source).toBe("markdown");

    // Open detail view and browse reference file in tree
    fireEvent.click(screen.getByText("文档助手"));
    await waitFor(() => expect(screen.getByTestId("skill-file-tree")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("skill-file-references/guide.md"));
    await waitFor(() => expect(screen.getByTestId("skill-details-modal")).toHaveTextContent("参考指南内容"));
  });

  test("ByokModelModal JSON import tab posts to /v1/models/providers/import", async () => {
    const payload: { body: Record<string, unknown> | null } = { body: null };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/models/providers/import") && init?.method === "POST") {
          payload.body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return jsonResponse({ imported: [{ id: "deepseek" }] });
        }
        if (url.endsWith("/v1/models/providers")) return jsonResponse([]);
        return jsonResponse([]);
      }),
    );

    render(<ByokModelModal initial={null} />);
    fireEvent.click(screen.getByTestId("byok-source-tab-json"));
    fireEvent.change(screen.getByTestId("byok-json-input"), { target: { value: '{"providers":[]}' } });
    fireEvent.click(screen.getByTestId("byok-json-import-btn"));
    await waitFor(() => expect(payload.body?.raw).toBe('{"providers":[]}'));
  });
});
