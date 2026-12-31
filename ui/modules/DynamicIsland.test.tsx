import { expect, open, test } from "nsh/test";
import { deriveIslandSnapshot, inferActivityForTool } from "../client/islandState";

test("inferActivityForTool 覆盖核心工具并映射至 39 枚线性动效图标", () => {
  expect(inferActivityForTool("cargo test --workspace").icon).toBe("terminal");
  expect(inferActivityForTool("bm25 search knowledge").icon).toBe("search");
  expect(inferActivityForTool("sync today goals").icon).toBe("checklist");
  expect(inferActivityForTool("deep reasoning").icon).toBe("thinking");
  expect(inferActivityForTool("compact context").icon).toBe("compress");
  expect(inferActivityForTool("swarm parallel workers").icon).toBe("swarm");
  expect(inferActivityForTool("mcp plug tool").icon).toBe("link_mcp");
  expect(inferActivityForTool("deploy release build").icon).toBe("deploy");
  expect(inferActivityForTool("unknown_custom_tool")).toMatchObject({ icon: "terminal", mobileStatus: "执行中" });
});

test("deriveIslandSnapshot 正确映射待机、等待、思考、流式、工具调用、任务与全部 5 类决策卡", () => {
  const idle = deriveIslandSnapshot({
    assistantName: "oka",
    generating: false,
    awaitingReply: false,
    messages: [],
    tasks: [],
    decisions: [],
    activeModelId: "deepseek-chat",
    activeGoalsCount: 2,
  });
  expect(idle.phase).toBe("idle");
  expect(idle.icon).toBe("switch");
  expect(idle.runningSub).toContain("deepseek-chat");
  expect(idle.runningSub).toContain("2 项追踪目标");

  const waiting = deriveIslandSnapshot({
    assistantName: "oka",
    generating: false,
    awaitingReply: true,
    messages: [{ id: "u1", role: "user", status: "complete", createdAt: 1, blocks: [{ type: "text", markdown: "hi" }] }],
    tasks: [],
    decisions: [],
    activeModelId: "gpt-4.1",
  });
  expect(waiting.phase).toBe("running");
  expect(waiting.icon).toBe("hourglass");
  expect(waiting.mobileStatus).toBe("等待中");

  const thinking = deriveIslandSnapshot({
    assistantName: "oka",
    generating: true,
    awaitingReply: false,
    messages: [{ id: "a1", role: "assistant", status: "streaming", createdAt: 2, thinking: "分析约束", blocks: [] }],
    tasks: [],
    decisions: [],
  });
  expect(thinking.icon).toBe("thinking");
  expect(thinking.mobileStatus).toBe("思考中");

  const streaming = deriveIslandSnapshot({
    assistantName: "oka",
    generating: true,
    awaitingReply: false,
    messages: [{ id: "a1", role: "assistant", status: "streaming", createdAt: 2, blocks: [{ type: "text", markdown: "你好" }] }],
    tasks: [],
    decisions: [],
  });
  expect(streaming.icon).toBe("streaming");
  expect(streaming.mobileStatus).toBe("回复中");

  const toolRun = deriveIslandSnapshot({
    assistantName: "oka",
    generating: true,
    awaitingReply: false,
    messages: [
      {
        id: "a1",
        role: "assistant",
        status: "streaming",
        createdAt: 2,
        blocks: [{ type: "tool_capsule", tool_name: "kb_search", label: "检索架构笔记", state: "running" }],
      },
    ],
    tasks: [],
    decisions: [],
  });
  expect(toolRun.icon).toBe("search");
  expect(toolRun.mobileStatus).toBe("检索中");

  const decisionKinds = [
    ["qr_takeover", "qr_scan", "待扫码"],
    ["approval", "shield", "待审批"],
    ["needs_review", "alert", "待核实"],
    ["disambiguation", "steer", "待选择"],
    ["ask_user", "choices", "待确认"],
  ] as const;
  for (const [kind, expectedIcon, expectedStatus] of decisionKinds) {
    const snap = deriveIslandSnapshot({
      assistantName: "oka",
      generating: false,
      awaitingReply: false,
      messages: [],
      tasks: [],
      decisions: [
        {
          decisionId: "d1",
          kind,
          status: "pending",
          title: "确认操作",
          body: "请确认",
          allowCustomInput: false,
          options: [],
          createdAt: 1,
        },
      ],
    });
    expect(snap.icon).toBe(expectedIcon);
    expect(snap.mobileStatus).toBe(expectedStatus);
  }
});

test("桌面端灵动岛替换顶部头像和名称，默认 198x42，点击展开 378x228 且 Esc 可收起", async () => {
  const app = await open("../App.tsx", {
    width: 1280,
    height: 840,
    reducedMotion: true,
    network: {},
  });
  await app.waitFor("id:dynamic-island");
  expect(app.shows("更换头像")).toBe(false);
  expect(app.shows("修改名称")).toBe(false);
  const compactBox = app.layout("id:dynamic-island")!;
  expect(Math.round(compactBox.width)).toBe(198);
  expect(Math.round(compactBox.height)).toBe(42);
  expect(app.texts()).toContain("有什么想一起做的？");

  await app.press("id:dynamic-island");
  await app.waitFor("收起详情");
  const expandedBox = app.layout("id:dynamic-island")!;
  expect(Math.round(expandedBox.width)).toBe(378);
  expect(Math.round(expandedBox.height)).toBe(228);
  expect(app.texts()).toContain("修改名称");
  expect(app.texts()).toContain("更换头像");

  await app.keyboard.press("escape");
  await app.waitUntil(() => Math.round(app.layout("id:dynamic-island")!.height) === 42);
});

test("移动端灵动岛默认 212x36 无文字且不遮挡聊天列表或目标右上角按钮", async () => {
  for (const [w, h] of [[390, 844], [360, 744]] as const) {
    const app = await open("../App.tsx", {
      width: w,
      height: h,
      reducedMotion: true,
      network: {},
    });
    await app.waitFor("id:dynamic-island");
    const box = app.layout("id:dynamic-island")!;
    const menu = app.layout("聊天列表")!;
    expect(Math.round(box.width)).toBe(212);
    expect(Math.round(box.height)).toBe(36);
    expect(box.x).toBeGreaterThan(menu.x + menu.width);
    expect(app.texts()).not.toContain("有什么想一起做的？");

    await app.press("id:bottom-goals");
    await app.waitFor("管理目标");
    const manageBtn = app.layout("管理目标")!;
    const goalIsland = app.layout("id:dynamic-island")!;
    expect(goalIsland.x + goalIsland.width).toBeLessThan(manageBtn.x);

    await app.press("id:bottom-chat");
    await app.press("id:dynamic-island");
    await app.waitFor("收起详情");
    const expBox = app.layout("id:dynamic-island")!;
    expect(Math.round(expBox.height)).toBe(236);
    expect(app.texts()).toContain("助手资料");
    await app.press("收起详情");
    await app.waitUntil(() => Math.round(app.layout("id:dynamic-island")!.height) === 36);
  }
});

test("直连 BYOK 流式对话期间灵动岛切换为运行态并在完成后触发完成态", async () => {
  const app = await open("../App.tsx", {
    width: 1280,
    height: 840,
    reducedMotion: true,
    clock: {},
    network: {
      "http://127.0.0.1:7788/v1/bootstrap": { status: 503 },
      ["POST https://api.openai.com/v1/chat/completions"]: () => ({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body:
          'data: {"choices":[{"delta":{"content":"灵动岛实时状态"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"测试完成！"}}]}\n\n' +
          'data: {"usage":{"prompt_tokens":10,"completion_tokens":8}}\n\n' +
          "data: [DONE]\n\n",
      }),
    },
  });
  await app.waitFor("id:auth-gate");
  await app.press("跳过登录");
  await app.waitFor("id:byok-modal");
  await app.press("id:byok-protocol-openai-completions");
  await app.type("id:byok-api-key", "sk-island-test");
  await app.press("保存并启用");
  await app.waitFor("id:dynamic-island");

  await app.type("id:composer", "你好");
  await app.press("发送");
  await app.waitFor("灵动岛实时状态测试完成！");
  await app.waitUntil(() => app.texts().includes("回复已完成"));
});
