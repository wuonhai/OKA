import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ChatComposer } from "../components/chat/ChatComposer.tsx";
import { ChatView } from "../components/chat/ChatView.tsx";
import { TaskStatusBar } from "../components/chat/TaskStatusBar.tsx";
import { formatScheduleOutcome, GoalsView } from "../components/goals/GoalsView.tsx";
import { MobileBottomNav } from "../components/layout/MobileNav.tsx";
import { SidebarRail } from "../components/layout/SidebarRail.tsx";
import { WorkbenchDrawer } from "../components/layout/WorkbenchDrawer.tsx";
import { LibraryView } from "../components/library/LibraryView.tsx";
import { PluginsView } from "../components/plugins/PluginsView.tsx";
import { authStore, EMPTY_BOOTSTRAP } from "../store/authStore.ts";
import { chatStore, EMPTY_THREAD_DATA, MAIN_THREAD_ID, patchDraft } from "../store/chatStore.ts";
import { DEFAULT_SANDBOX, resetSettingsState, settingsStore } from "../store/settingsStore.ts";
import { uiStore } from "../store/uiStore.ts";
import { resetWorkspaceState, workspaceStore } from "../store/workspaceStore.ts";
import type { PluginBundleView, Schedule } from "../types/index.ts";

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

const SAMPLE_PLUGIN: PluginBundleView = {
  id: "plg-research",
  name: "research-pack",
  displayName: "深度研究包",
  version: "1.2.0",
  description: "整合联网搜索与摘要技能的研究插件包。",
  author: "OKA Team",
  category: "研究",
  enabled: true,
  source: "bundle",
  connectorIds: ["mcp-web"],
  skillIds: ["sk-summary"],
  showcases: [
    {
      id: "sc-1",
      text: "追踪 AI 最新进展",
      query: "帮我整理本周 AI 领域的 5 条核心动态",
    },
    {
      id: "sc-2",
      text: "对比两份财报",
      query: "帮我对比这两份季度财报的营收增速",
    },
  ],
  installedAt: Date.now(),
};

describe("Scheme B web experience suite", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetSettingsState();
    resetWorkspaceState();
    chatStore.setState({
      activeThreadId: MAIN_THREAD_ID,
      threads: [],
      byThread: { [MAIN_THREAD_ID]: { ...EMPTY_THREAD_DATA } },
      drafts: {},
      jumpMessageId: null,
      sending: false,
      awaitingReply: false,
      awaitingReplyByThread: {},
    });
    uiStore.setState({
      route: "chat",
      workbenchOpen: false,
      settingsOpen: false,
      settingsSection: "appearance",
      splitOpen: false,
      viewportWidth: 1280,
      composerFocusSeq: 0,
      toast: null,
    });
    authStore.setState({
      connected: false,
      authMode: null,
      authInfo: null,
      bootstrap: { ...EMPTY_BOOTSTRAP },
    });
  });

  test("SidebarRail shows 6 primary nav entries with active channel emerald dot; MobileBottomNav shows 5 tabs and Escape closes More menu", () => {
    workspaceStore.setState({
      liveStatus: {
        runningTasks: [],
        pendingDecisions: [],
        queuedSchedules: 0,
        activeChannels: ["feishu"],
      },
    });
    const onNavigate = vi.fn();
    const { rerender } = render(
      <SidebarRail
        route="chat"
        chatVisible
        onNavigate={onNavigate}
        onOpenSettings={() => {}}
        onOpenProfile={() => {}}
      />,
    );

    expect(screen.getByTestId("rail-chat")).toBeInTheDocument();
    expect(screen.getByTestId("rail-search")).toBeInTheDocument();
    expect(screen.getByTestId("rail-plugins")).toBeInTheDocument();
    expect(screen.getByTestId("rail-schedules")).toBeInTheDocument();
    expect(screen.getByTestId("rail-channels")).toBeInTheDocument();
    expect(screen.getByTestId("rail-library")).toBeInTheDocument();
    expect(screen.getByTestId("rail-channels-dot")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("rail-plugins"));
    expect(onNavigate).toHaveBeenCalledWith("plugins");

    rerender(
      <MobileBottomNav route="chat" onNavigate={onNavigate} onOpenSettings={() => {}} />,
    );
    expect(screen.getByTestId("mobile-nav-chat")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-nav-plugins")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-nav-schedules")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-nav-library")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-nav-more")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("mobile-nav-more"));
    expect(screen.getByTestId("mobile-more-menu")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-more-channels")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-more-goals")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("mobile-more-menu")).not.toBeInTheDocument();
  });

  test("TaskStatusBar hides when empty and navigates/opens WorkbenchDrawer when populated", () => {
    workspaceStore.setState({
      liveStatus: { runningTasks: [], pendingDecisions: [], queuedSchedules: 0, activeChannels: [] },
    });
    const { container, rerender } = render(<TaskStatusBar />);
    expect(container.firstChild).toBeNull();

    workspaceStore.setState({
      liveStatus: {
        runningTasks: [
          { taskId: "t1", title: "分析财报", state: "running", stepLabel: "读取表格", progress: 50, updatedAt: Date.now(), threadId: "thr-1" },
        ],
        pendingDecisions: [
          {
            decisionId: "d1",
            kind: "approval",
            status: "pending",
            title: "写入报告",
            body: "需要写入",
            allowCustomInput: false,
            options: [],
            createdAt: Date.now(),
            threadId: "thr-2",
          },
        ],
        queuedSchedules: 2,
        activeChannels: [],
      },
    });
    rerender(<TaskStatusBar />);

    expect(screen.getByTestId("status-pending-decisions")).toHaveTextContent("1 项待审批");
    expect(screen.getByTestId("status-running-tasks")).toHaveTextContent("1 个任务进行中");
    expect(screen.getByTestId("status-queued-schedules")).toHaveTextContent("2 个定时排队中");

    fireEvent.click(screen.getByTestId("status-running-tasks"));
    expect(uiStore.getState().workbenchOpen).toBe(true);

    fireEvent.click(screen.getByTestId("status-pending-decisions"));
    expect(chatStore.getState().activeThreadId).toBe("thr-2");

    fireEvent.click(screen.getByTestId("status-queued-schedules"));
    expect(uiStore.getState().route).toBe("schedules");
  });

  test("ChatView empty hero prioritizes enabled plugin showcases and prefills composer", () => {
    authStore.setState({
      bootstrap: {
        ...EMPTY_BOOTSTRAP,
        profile: { ...EMPTY_BOOTSTRAP.profile, assistantName: "小助手" },
      },
    });
    settingsStore.setState({ plugins: [SAMPLE_PLUGIN] });
    render(<ChatView compact={false} hasFloatingMenu={false} />);

    expect(screen.getByText("你好，我是 小助手")).toBeInTheDocument();
    const pills = screen.getByTestId("quick-starter-pills");
    expect(within(pills).getByText("追踪 AI 最新进展")).toBeInTheDocument();

    fireEvent.click(within(pills).getByText("追踪 AI 最新进展"));
    expect(chatStore.getState().drafts[MAIN_THREAD_ID]?.text).toBe("帮我整理本周 AI 领域的 5 条核心动态");
    expect(uiStore.getState().composerFocusSeq).toBe(1);
  });

  test("ChatComposer approval pill updates sandbox policy, is read-only for hosted user, and model/workbench buttons work", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body || "{}"));
      return jsonResponse(parsed);
    });
    authStore.setState({
      connected: true,
      authMode: "byok",
      bootstrap: { ...EMPTY_BOOTSTRAP, authMode: "local_byok", modelConfigLocked: false },
    });
    settingsStore.setState({
      sandbox: { ...DEFAULT_SANDBOX, approvalMode: "ask_unsafe" },
      providers: [
        {
          id: "openai",
          name: "OpenAI",
          api: "openai",
          baseUrl: "https://api.example.com",
          hasKey: true,
          enabled: true,
          models: [{ id: "org/gpt-5-mini", label: "GPT-5 Mini", contextWindow: 128000 }],
        },
      ],
      routing: { primary: { providerId: "openai", modelId: "org/gpt-5-mini" } },
    });

    const { rerender } = render(<ChatComposer onSend={() => {}} />);
    expect(screen.getByTestId("composer-approval-pill")).toHaveTextContent("智能授权");
    expect(screen.getByTestId("composer-model-pill")).toHaveTextContent("gpt-5-mini");

    fireEvent.click(screen.getByTestId("composer-approval-pill"));
    fireEvent.click(screen.getByTestId("approval-option-strict"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/v1/sandbox/policy"),
        expect.objectContaining({
          method: "PUT",
          body: expect.stringContaining('"approvalMode":"strict"'),
        }),
      );
    });

    fireEvent.click(screen.getByTestId("composer-model-pill"));
    expect(uiStore.getState().settingsOpen).toBe(true);
    expect(uiStore.getState().settingsSection).toBe("models");

    fireEvent.click(screen.getByTestId("workbench-toggle-btn"));
    expect(uiStore.getState().workbenchOpen).toBe(true);

    // Hosted standard user: approval pill is disabled
    authStore.setState({
      authMode: "account",
      bootstrap: { ...EMPTY_BOOTSTRAP, authMode: "account_hosted", role: "user", modelConfigLocked: true },
    });
    rerender(<ChatComposer onSend={() => {}} />);
    expect(screen.getByTestId("composer-approval-pill")).toBeDisabled();
  });

  test("WorkbenchDrawer switches tabs, checks off todo, jumps to source chat, and closes on Escape", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ id: "td-1", title: "提交周报", status: "done" }),
    );
    authStore.setState({ connected: true });
    uiStore.setState({ workbenchOpen: true });
    workspaceStore.setState({
      todos: [{ id: "td-1", title: "提交周报", status: "open" }],
      artifacts: [
        {
          id: "art-1",
          title: "summary.md",
          kind: "file",
          mime: "text/markdown",
          size: 1024,
          threadId: "thr-9",
          messageId: "msg-42",
          createdAt: Date.now(),
        },
      ],
    });

    render(<WorkbenchDrawer />);
    fireEvent.click(screen.getByRole("button", { name: "标记完成 提交周报" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/v1/todos/td-1"),
        expect.objectContaining({ method: "PATCH" }),
      );
    });

    fireEvent.click(screen.getByTestId("workbench-tab-artifacts"));
    fireEvent.click(screen.getByTestId("workbench-artifact-jump-art-1"));
    expect(chatStore.getState().activeThreadId).toBe("thr-9");
    expect(chatStore.getState().jumpMessageId).toBe("msg-42");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(uiStore.getState().workbenchOpen).toBe(false);
  });

  test("PluginsView renders bundles, runs inline & modal showcase, toggles, and imports JSON bundle", async () => {
    const captured: { importBody: string | null } = { importBody: null };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v1/plugins/plg-research/toggle")) {
        return jsonResponse({ ...SAMPLE_PLUGIN, enabled: false });
      }
      if (u.endsWith("/v1/plugins/import")) {
        captured.importBody = String(init?.body || "");
        return jsonResponse({
          ...SAMPLE_PLUGIN,
          id: "plg-new",
          name: "new-pack",
          displayName: "新建插件包",
        });
      }
      if (u.endsWith("/v1/plugins")) {
        return jsonResponse([SAMPLE_PLUGIN]);
      }
      return jsonResponse([]);
    });

    authStore.setState({ connected: true });
    settingsStore.setState({ plugins: [SAMPLE_PLUGIN] });
    render(<PluginsView />);

    expect(screen.getByTestId("plugin-card-plg-research")).toBeInTheDocument();

    // Inline showcase quick launch
    fireEvent.click(screen.getByTestId("plugin-inline-showcase-sc-1"));
    expect(uiStore.getState().route).toBe("chat");
    expect(chatStore.getState().drafts[MAIN_THREAD_ID]?.text).toBe("帮我整理本周 AI 领域的 5 条核心动态");

    // Reset draft and test detail modal showcase try button
    patchDraft(MAIN_THREAD_ID, (p) => ({ ...p, text: "" }));
    fireEvent.click(screen.getByTestId("plugin-card-plg-research"));
    expect(screen.getByTestId("plugin-detail-modal")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("showcase-try-sc-2"));
    expect(screen.queryByTestId("plugin-detail-modal")).not.toBeInTheDocument();
    expect(chatStore.getState().drafts[MAIN_THREAD_ID]?.text).toBe("帮我对比这两份季度财报的营收增速");

    // Import JSON bundle
    fireEvent.click(screen.getByTestId("open-plugin-import-btn"));
    fireEvent.change(screen.getByTestId("plugin-import-manifest"), {
      target: { value: '{"name":"new-pack","displayName":"新建插件包","version":"1.0.0"}' },
    });
    fireEvent.click(screen.getByTestId("plugin-import-submit"));

    await waitFor(() => {
      expect(captured.importBody).toContain('"manifestJson"');
      expect(captured.importBody).toContain("new-pack");
    });
  });

  test("GoalsView creates schedule with activeHours and autoDeliverIm, renders badges and outcome labels", async () => {
    const captured: { createBody: Record<string, unknown> | null } = { createBody: null };
    const existing: Schedule = {
      id: "sch-1",
      title: "晨间汇总",
      prompt: "整理消息",
      kind: "daily",
      expression: "09:00",
      timezone: "Asia/Shanghai",
      status: "active",
      activeHours: { start: "08:00", end: "22:00" },
      autoDeliverIm: true,
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v1/schedules") && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        captured.createBody = body;
        return jsonResponse({ id: "sch-2", ...body });
      }
      if (u.endsWith("/runs")) {
        return jsonResponse([
          { id: "r1", scheduleId: "sch-1", ranAt: Date.now(), outcome: "skipped_quiet_hours", summary: "夜间静默" },
          { id: "r2", scheduleId: "sch-1", ranAt: Date.now(), outcome: "queued_busy", summary: "等待执行" },
        ]);
      }
      return jsonResponse({});
    });

    authStore.setState({ connected: true });
    workspaceStore.setState({ schedules: [existing] });
    render(<GoalsView initialTab="schedules" />);

    expect(screen.getByTestId("schedule-active-hours-sch-1")).toHaveTextContent("活跃 08:00-22:00");
    expect(screen.getByTestId("schedule-auto-im-sch-1")).toHaveTextContent("自动推 IM");
    expect(formatScheduleOutcome("skipped_quiet_hours")).toBe("静默时段跳过");
    expect(formatScheduleOutcome("queued_busy")).toBe("主会话忙，已排队");

    // Expand run history and confirm localized labels
    fireEvent.click(screen.getByRole("button", { name: "记录" }));
    await waitFor(() => {
      expect(screen.getByText(/静默时段跳过/)).toBeInTheDocument();
      expect(screen.getByText(/主会话忙，已排队/)).toBeInTheDocument();
    });

    // Enable activeHours in create form and choose times via GlassSelect
    fireEvent.change(screen.getByPlaceholderText("计划标题（如：每日晨报）"), { target: { value: "晚间复盘" } });
    fireEvent.change(screen.getByPlaceholderText("到期后执行的指令（Asia/Shanghai）…"), { target: { value: "总结今日" } });
    const switches = screen.getAllByRole("switch", { name: "活跃时段 / 免打扰" });
    fireEvent.click(switches[0]);
    pickGlassOption("schedule-create-start", "09:00");
    pickGlassOption("schedule-create-end", "21:30");
    fireEvent.click(screen.getByRole("button", { name: "创建计划" }));

    await waitFor(() => {
      expect(captured.createBody).toMatchObject({
        title: "晚间复盘",
        activeHours: { start: "09:00", end: "21:30" },
        autoDeliverIm: true,
      });
    });
  });

  test("LibraryView jumps to source thread and message from artifact card", () => {
    workspaceStore.setState({
      artifacts: [
        {
          id: "art-jump-1",
          title: "report.pdf",
          kind: "file",
          mime: "application/pdf",
          size: 2048,
          threadId: "thr-src",
          messageId: "msg-src",
          createdAt: Date.now(),
        },
      ],
    });
    render(<LibraryView />);
    fireEvent.click(screen.getByTestId("artifact-jump-art-jump-1"));
    expect(uiStore.getState().route).toBe("chat");
    expect(chatStore.getState().activeThreadId).toBe("thr-src");
    expect(chatStore.getState().jumpMessageId).toBe("msg-src");
  });

  test("ChatComposer shows 未配置模型 when providers list is empty", () => {
    settingsStore.setState({ providers: [], routing: null });
    render(<ChatComposer onSend={() => {}} />);
    expect(screen.getByTestId("composer-model-pill")).toHaveTextContent("未配置模型");
  });
});
