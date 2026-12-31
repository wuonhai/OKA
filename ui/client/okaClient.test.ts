import { Storage } from "nsh";
import { expect, open, test } from "nsh/test";
import { hasOriginal, MAX_ATTACHMENT_BYTES } from "./attachmentFiles";
import { detectByokVendor, detectDefaultBaseUrl, emptyReleaseBootstrap, extractEmbedTokenFromHash, joinProviderUrl, OkaStore, parseDiscoveredModels } from "./okaClient";
import { addGoalDraft, goalDraft, renameGoalDraft, subGoalDraft } from "./goals";

class ReconnectingStore extends OkaStore {
  online = false;

  protected override async request<T>(path: string): Promise<T | null> {
    if (!this.online) return null;
    switch (path) {
      case "/v1/bootstrap": return { remoteStatus: {}, isMock: false } as T;
      case "/v1/chat/snapshot": return { messages: [], tasks: [], decisions: [] } as T;
      case "/v1/todos":
      case "/v1/artifacts":
      case "/v1/models/providers": return [] as T;
      case "/v1/triage/policy": return { dedupeWindowSec: 999 } as T;
      case "/v1/memory/docs/USER.md": return { content: "服务端资料" } as T;
      default: return null;
    }
  }
}

test("目标追问只在同一会话生效，保存名称后仍保留原目标和子任务关系", async () => {
  const store = new ReconnectingStore();
  await store.connect();
  const count = store.todos().length;
  await store.sendMessage(addGoalDraft);
  const side = store.createThread("另一段对话");
  await store.sendMessage("打卡");
  expect(store.todos()).toHaveLength(count);
  store.selectThread("main");
  await store.sendMessage("每周阅读");
  expect(store.todos()).toHaveLength(count + 1);
  const parent = store.todos()[0];
  expect(parent.title).toBe("每周阅读");
  await store.sendMessage(subGoalDraft(parent.title));
  await store.sendMessage("借两本书");
  expect(store.todos()[0]).toMatchObject({ title: "借两本书", parentId: parent.id });
  await store.sendMessage(renameGoalDraft(parent.title));
  await store.sendMessage("每周精读");
  expect(store.todos().find((item) => item.id === parent.id)?.title).toBe("每周精读");
  expect(store.todos()[0].parentId).toBe(parent.id);
  store.selectThread(side);
  await store.sendMessage(addGoalDraft);
  await store.sendMessage("修改名字");
  await store.sendMessage("取消");
  await store.sendMessage("随便聊聊");
  expect(store.todos()).toHaveLength(count + 2);
  await store.sendMessage("修改名字");
  await store.sendMessage("给每周精读加个子任务：梳理大纲");
  expect(store.todos()[0]).toMatchObject({ title: "梳理大纲", parentId: parent.id });
  store.dispose();
  await Storage.removeItem("oka.offline.v1");
});

test("离线发送后保存目标和子目标，空草稿只追问，重开后仍能按父目标追踪", async () => {
  const store = new ReconnectingStore();
  await store.connect();
  const count = store.todos().length;
  const schedules = store.schedules();
  await store.sendMessage(goalDraft("其他"));
  expect(store.todos()).toHaveLength(count);
  const command = "请创建一个名为『界面验证』的目标，不设提醒，不执行任务";
  await store.sendMessage(command);
  await store.sendMessage(command);
  expect(store.todos()).toHaveLength(count + 1);
  const parent = store.todos()[0];
  expect(parent).toMatchObject({ title: "界面验证", category: "其他", note: "已创建，不设提醒，不执行任务。" });
  expect(store.schedules()).toEqual(schedules);
  const draft = subGoalDraft(parent.title);
  await store.sendMessage(draft + " ");
  expect(store.todos()).toHaveLength(count + 1);
  await store.sendMessage(draft + "测试动画");
  await store.sendMessage(draft + "测试动画");
  expect(store.todos()).toHaveLength(count + 2);
  store.dispose();

  const reopened = new ReconnectingStore();
  await reopened.connect();
  // This file also exercises first-run behavior in the same storage scope.
  await Storage.removeItem("oka.offline.v1");
  expect(reopened.todos()[0]).toMatchObject({ parentId: parent.id, title: "测试动画", category: "其他", status: "open" });
  expect(reopened.todos()[1]).toEqual(parent);
  reopened.dispose();
});

test("离线完成时间可重读，重命名保留时间，重新追踪时清除且日程不会自动启用", async () => {
  const store = new ReconnectingStore();
  await store.connect();
  const before = Date.now();
  await store.toggleGoal(store.todos()[0]);
  await store.toggleGoal(store.schedules()[0]);
  const todo = store.todos()[0];
  const schedule = store.schedules()[0];
  expect(todo.completedAt! >= before && todo.completedAt! <= Date.now()).toBe(true);
  expect(schedule.completedAt! >= before && schedule.completedAt! <= Date.now()).toBe(true);
  await store.renameGoal(todo, "已完成的目标");
  await store.renameGoal(schedule, "已完成的日程");
  store.dispose();

  const reopened = new ReconnectingStore();
  await reopened.connect();
  expect(reopened.todos()[0]).toMatchObject({ status: "done", completedAt: todo.completedAt });
  expect(reopened.schedules()[0]).toMatchObject({ status: "completed", completedAt: schedule.completedAt });
  await reopened.toggleGoal(reopened.todos()[0]);
  await reopened.toggleGoal(reopened.schedules()[0]);
  expect(reopened.todos()[0].status).toBe("open");
  expect(reopened.schedules()[0].status).toBe("paused");
  expect(reopened.todos()[0].completedAt).toBe(undefined);
  expect(reopened.schedules()[0].completedAt).toBe(undefined);
  reopened.dispose();
  await Storage.removeItem("oka.offline.v1");
});

test("在线 mock 只在发送成功后保存，连续发送不会发起两次创建，真实服务不自动创建", async () => {
  class MockStore extends OkaStore {
    accepted = false;
    posted = 0;
    protected override async request<T>(path: string, init?: RequestInit): Promise<T | null> {
      if (path === "/v1/chat/send") return this.accepted ? { messageId: "accepted" } as T : null;
      if (path === "/v1/todos" && init?.method === "POST") {
        this.posted++;
        return JSON.parse(String(init.body)) as T;
      }
      return null;
    }
  }
  const store = new MockStore();
  await store.connect();
  store.connected.set(true);
  const command = goalDraft("健康") + "每周跑步三次";
  const before = store.todos();
  expect(await store.sendMessage(command)).toBe(false);
  expect(store.posted).toBe(0);
  expect(store.todos()).toEqual(before);
  store.accepted = true;
  await Promise.all([store.sendMessage(command), store.sendMessage(command)]);
  expect(store.posted).toBe(1);
  expect(store.todos()[0]).toMatchObject({ title: "每周跑步三次", category: "健康" });
  await store.sendMessage(goalDraft("职业") + "写报告", [], "quoted");
  store.bootstrap.update((boot) => ({ ...boot, isMock: false }));
  await store.sendMessage(goalDraft("职业") + "写报告");
  expect(store.posted).toBe(1);
  store.dispose();
});

test("stopping a local reply saves the visible text and never redirects it to another thread", async () => {
  const store = new ReconnectingStore();
  await store.connect();
  const main = store.messages();
  const id = store.createThread("片段显示");
  await store.sendMessage("写封简短的信");
  expect(store.generating()).toBe(true);
  const visible = store.visibleMessages().at(-1)!.blocks;
  await store.stopChat();
  expect(store.generating()).toBe(false);
  expect(store.messages().at(-1)).toMatchObject({ status: "stopped", blocks: visible });
  await store.sendMessage("换一个话题");
  store.selectThread("main");
  expect(store.visibleMessages()).toEqual(main);
  expect(store.generating()).toBe(false);
  store.selectThread(id);
  expect(store.visibleMessages().at(-1)?.status).toBe("complete");
  expect(store.visibleMessages()[1]).toMatchObject({ status: "stopped", blocks: visible });
  store.deleteThread(id);
  store.dispose();
});

test("failed reconnect restores first-run defaults and keeps side chats created online", async () => {
  const store = new ReconnectingStore();
  const messages = store.messages();
  const providers = store.providers();
  const artifacts = store.artifacts();
  const profile = await store.readMemoryDoc("USER.md");
  store.online = true;
  await store.connect();
  expect(store.messages()).toHaveLength(0);
  expect(await store.readMemoryDoc("USER.md")).toBe("服务端资料");
  const side = store.createThread("在连接期间新建");
  await store.sendMessage("给我几个方案");
  store.online = false;
  await store.connect();
  expect(store.connected()).toBe(false);
  expect(store.activeThreadId()).toBe(side);
  expect(store.decisionsForThread(side)).toHaveLength(1);
  store.selectThread("main");
  expect(store.messages()).toEqual(messages);
  expect(store.providers()).toEqual(providers);
  expect(store.artifacts()).toEqual(artifacts);
  expect(await store.readMemoryDoc("USER.md")).toBe(profile);
  store.deleteThread(side);
  store.dispose();
});

test("offline edits after a failed reconnect persist without replacing prior local records", async () => {
  const store = new ReconnectingStore();
  await store.connect();
  await store.sendMessage("离线记录");
  const before = store.messages();
  await store.createTodo("离线任务");
  await store.saveMemoryDoc("USER.md", "本地资料");
  await store.updateTriage({ ...store.triage(), dedupeWindowSec: 36 });
  store.online = true;
  await store.connect();
  await store.connect();
  expect(store.todos()).toHaveLength(0);
  expect(store.triage().dedupeWindowSec).toBe(999);
  expect(await store.readMemoryDoc("USER.md")).toBe("服务端资料");
  store.online = false;
  await store.connect();
  await store.sendMessage("再次离线");
  await store.createTodo("新任务");
  await store.updateSandbox({ ...store.sandbox(), denyNetwork: true });
  store.dispose();

  const reopened = new ReconnectingStore();
  await reopened.connect();
  expect(reopened.messages().slice(0, before.length)).toEqual(before);
  expect(reopened.messages()).toHaveLength(before.length + 2);
  expect(reopened.todos().slice(0, 2).map((todo) => todo.title)).toEqual(["新任务", "离线任务"]);
  expect(reopened.triage().dedupeWindowSec).toBe(36);
  expect(await reopened.readMemoryDoc("USER.md")).toBe("本地资料");
  reopened.dispose();
});

test("side chats isolate messages, decisions, and reactions from the main thread", async () => {
  const store = new OkaStore();
  const main = store.messages();
  const id = store.createThread();
  expect(store.messages()).toHaveLength(0);
  await store.sendMessage("给我几个方案");
  expect(store.threads().find((t) => t.id === id)?.title).toBe("给我几个方案");
  const card = store.decisions()[0];
  await store.resolveDecision(card.decisionId, "", "自定义");
  const first = store.messages()[0].id;
  await store.toggleReaction(first, "👍");
  store.renameThread(id, "格式讨论");
  store.selectThread("main");
  expect(store.messages()).toEqual(main);
  expect(store.decisions()).toHaveLength(0);
  store.jumpToMessage(id, first);
  expect(store.jumpMessageId()).toBe(first);
  expect(store.decisions()[0].resolutionLabel).toBe("自定义");
  expect(store.messages()[0].reactions?.some((r) => r.emoji === "👍")).toBe(true);
  store.deleteThread(id);
  expect(store.activeThreadId()).toBe("main");
  expect(store.messagesForThread(id)).toHaveLength(0);
  store.dispose();
});

test("offline state survives reopening, including attachments, replies and todo changes", async () => {
  const store = new OkaStore();
  await store.connect();
  const id = store.createThread("采购清单");
  const file = { id: "receipt", name: "报价单.xlsx", mime: "application/octet-stream", size: 2000 };
  expect(await store.sendMessage("", [file])).toBe(true);
  const replyToId = store.messages()[0].id;
  await store.sendMessage("已收到", [], replyToId);
  store.pinThread(id, true);
  store.archiveThread(id, true);
  let todo = "";
  await store.createTodo("核实报价", (created) => { todo = created; });
  await store.updateTodo(todo, "复核报价");
  await store.toggleTodo(store.todos().find((item) => item.id === todo)!);
  await store.deleteArtifact("art_meeting_md");
  await store.saveMemoryDoc("USER.md", "每周二复盘采购进展");
  await store.updateTriage({ ...store.triage(), dedupeWindowSec: 90 });
  store.dispose();

  const reopened = new OkaStore();
  await reopened.connect();
  expect(reopened.threads().find((t) => t.id === id)).toMatchObject({ pinned: true, archived: true });
  reopened.archiveThread(id, false);
  reopened.pinThread(id, false);
  expect(reopened.threads().find((t) => t.id === id)).toMatchObject({ pinned: false, archived: false });
  reopened.selectThread(id);
  expect(reopened.messages()[0].attachments).toEqual([file]);
  expect(reopened.messages()[2].replyToId).toBe(replyToId);
  expect(reopened.todos().find((item) => item.id === todo))
    .toMatchObject({ title: "复核报价", status: "done" });
  expect(reopened.artifacts().some((a) => a.id === "art_meeting_md")).toBe(false);
  expect(await reopened.readMemoryDoc("USER.md")).toBe("每周二复盘采购进展");
  expect(reopened.triage().dedupeWindowSec).toBe(90);
  reopened.deleteThread(id);
  await reopened.deleteTodo(todo);
  reopened.dispose();
});

test("manage plans, listeners and todos through the narrow dark schedule page", async () => {
  const app = await open("../App.tsx", { width: 375, height: 740, platform: "web", colorScheme: "dark" });
  await app.keyboard.press("mod+k");
  await app.type("search", "日程计划");
  await app.press("打开日程计划");
  expect(app.texts()).toContain("即将执行");
  await app.press("新建计划");
  await app.press("创建计划");
  expect(app.texts()).toContain("请填写计划名称");
  await app.type("entry-title", "工作日记");
  await app.type("entry-details", "总结本周工作。");
  await app.press("重复频率");
  await app.press("每周");
  await app.press("创建计划");
  await app.press("切换计划 工作日记");
  expect(app.texts()).toContain("已暂停");
  await app.press("编辑 工作日记");
  await app.clear("entry-title");
  await app.type("entry-title", "每周日记");
  await app.press("保存更改");
  await app.press("管理 每周日记");
  await app.press("删除计划");
  await app.press("确认删除");
  expect(app.texts()).not.toContain("每周日记");

  await app.press("实时监听");
  await app.press("新建监听");
  await app.type("entry-title", "接口状态");
  await app.type("entry-target", "https://example.org");
  await app.type("entry-details", "返回错误码");
  await app.press("创建监听");
  await app.press("试运行 接口状态");
  expect(app.texts().join(" ")).toMatch("接口状态 暂无匹配事件");
  await app.press("切换监听 接口状态");
  expect(app.texts()).toContain("已暂停");

  await app.press("轻待办");
  await app.press("新建待办");
  await app.type("entry-title", "查看进度");
  await app.press("创建待办");
  await app.press("完成 查看进度");
  expect(app.texts()).toContain("已完成");
  await app.press("搜索日程");
  await app.type("schedule-search", "未匹配");
  await app.press("清除筛选");
  await app.press("筛选待办");
  await app.press("已完成");
  expect(app.texts()).toContain("查看进度");
  expect(app.texts()).not.toContain("接入外部生图 MCP 服务做测试");
});

test("a server poll cannot replace the selected side chat, and a failed send keeps its draft", async () => {
  let latest = "主聊天上次回复";
  const base = "http://127.0.0.1:3090/v1";
  const app = await open("../App.tsx", {
    width: 1240, height: 860, platform: "windows", clock: {},
    network: {
      [base + "/bootstrap"]: { body: {
        profile: { userName: "你", assistantName: "oka" }, capabilities: {}, remoteStatus: {},
      } },
      [base + "/chat/snapshot"]: () => ({ body: {
        messages: [{ id: "msg", role: "assistant", status: "complete", createdAt: 100,
          blocks: [{ type: "text", markdown: latest }] }],
        tasks: [], decisions: [],
      } }),
      ["POST " + base + "/chat/send"]: { status: 503 },
    },
  });
  await app.waitFor(latest, { timeout: 1200 });
  await app.press("新建旁聊");
  await app.type("composer", "只在旁聊中显示");
  await app.press("发送");
  latest = "主聊天的新回复";
  await app.wait(2100);
  expect(app.texts()).toContain("只在旁聊中显示");
  expect(app.texts()).not.toContain(latest);
  await app.press("主聊天");
  await app.waitFor(latest);
  await app.type("composer", "保留未发送的草稿");
  await app.press("发送");
  await app.waitFor("发送失败，请检查服务连接后重试");
  expect(app.value("composer")).toBe("保留未发送的草稿");
});

const VALID_HEX64 = "a".repeat(64);

function makeJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

async function cleanClientStorage() {
  for (const k of [
    "oka.serverUrl.v1",
    "oka.auth.token",
    "oka.auth.mode",
    "oka.side-chats.v1",
    "oka.offline.v1",
    "oka.offline-settings.v1",
    "oka.release.side-chats.v1",
    "oka.release.data.v1",
    "oka.release.settings.v1",
    "oka.byok.providers.v1",
    "oka.byok.keys.v1",
    "oka.byok.routing.v1",
    "oka.byok.usage.v1",
  ]) {
    await Storage.removeItem(k).catch(() => {});
  }
}

test("default baseUrl and Storage oka.serverUrl.v1 persistence work across web and native hosts", async () => {
  await cleanClientStorage();
  expect(detectDefaultBaseUrl("https://app.example.com:8443")).toBe("https://app.example.com:8443");
  expect(detectDefaultBaseUrl("http://oka.internal/")).toBe("http://oka.internal");
  expect(detectDefaultBaseUrl("null")).toBe("http://127.0.0.1:7788");
  expect(detectDefaultBaseUrl(undefined)).toBe("http://127.0.0.1:7788");

  const store = new OkaStore();
  try {
    expect(store.baseUrl()).toBe(detectDefaultBaseUrl());
    expect(await store.setServerUrl("not-a-url")).toBe(false);
    expect(await store.setServerUrl("https://cloud.oka.test:8443/")).toBe(true);
    expect(store.baseUrl()).toBe("https://cloud.oka.test:8443");
    expect(await Storage.getItem("oka.serverUrl.v1")).toBe("https://cloud.oka.test:8443");
  } finally {
    store.dispose();
    await cleanClientStorage();
  }
});

test("embed token extraction strips hash safely and postMessage authenticates hosted mode", async () => {
  await cleanClientStorage();
  const parsed = extractEmbedTokenFromHash("#embed_token=emb_secret_1&view=chat", "/ui", "?k=1");
  expect(parsed).toEqual({ token: "emb_secret_1", cleanUrl: "/ui?k=1#view=chat" });
  const emptyParsed = extractEmbedTokenFromHash("#view=chat", "/ui", "");
  expect(emptyParsed).toEqual({ token: null, cleanUrl: null });

  const origFetch = globalThis.fetch;
  const authHeadersSeen: string[] = [];
  (globalThis as { fetch: typeof fetch }).fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    authHeadersSeen.push(`${url} -> ${headers.get("Authorization") ?? ""}`);
    if (url.endsWith("/v1/bootstrap")) {
      return makeJsonResponse({
        version: "0.2.0",
        serverMode: "server",
        isMock: false,
        authMode: "account_hosted",
        embedEnabled: true,
        capabilities: {},
        remoteStatus: {},
        profile: { userName: "嵌入用户", assistantName: "oka" },
      });
    }
    if (url.endsWith("/v1/auth/me")) {
      return makeJsonResponse({
        authenticated: true,
        accountId: "acc_embed",
        username: "embed_user",
        role: "user",
        workspaceId: "ws_embed",
        authMode: "account_hosted",
        modelConfigLocked: true,
        quota: { tokenLimit: 5000, tokenUsed: 100, tokenRemaining: 4900, unlimited: false },
      });
    }
    if (url.endsWith("/v1/events")) {
      return new Response("event: hello\ndata: {\"type\":\"hello\",\"payload\":{\"server_mode\":\"server\",\"is_mock\":false,\"capabilities\":{},\"active_task_ids\":[]}}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.includes("/v1/threads")) return makeJsonResponse({ items: [] });
    if (url.includes("/v1/chat/snapshot")) return makeJsonResponse({ messages: [], tasks: [], decisions: [] });
    if (url.includes("/v1/usage/report")) return makeJsonResponse({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
    if (url.includes("/v1/remote/status")) return makeJsonResponse({});
    if (url.includes("/v1/triage/policy")) return makeJsonResponse({ enabled: true, digestIntervalSec: 30, dedupeWindowSec: 60, quietHours: "", escalationPriority: "high" });
    if (url.includes("/v1/sandbox/policy")) return makeJsonResponse({ mode: "safe", workspaceAccess: "rw", networkAccess: "restricted", blockedDomains: [], allowShell: false });
    if (url.includes("/v1/models/routing")) return makeJsonResponse({ primary: { providerId: "hosted", modelId: "gpt-4.1" } });
    return makeJsonResponse([]);
  }) as typeof fetch;

  const store = new OkaStore();
  try {
    await store.connect();
    expect(store.processEmbedMessage({
      type: "oka:embed-token",
      token: "emb_msg_777",
      baseUrl: "https://embed.example.com/",
    })).toBe(true);
    await flushMicrotasks(20);
    await new Promise((r) => setTimeout(r, 20));
    expect(store.baseUrl()).toBe("https://embed.example.com");
    expect(store.isEmbedSession()).toBe(true);
    expect(store.authMode()).toBe("account");
    expect(store.authScreenVisible()).toBe(false);
    expect(store.isModelConfigLocked()).toBe(true);
    expect(authHeadersSeen.some((entry) => entry.includes("/v1/auth/me -> Bearer emb_msg_777"))).toBe(true);
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("hosted login, 401 expiry without offline seed fallback, cache scoping, and logout", async () => {
  await cleanClientStorage();
  const origFetch = globalThis.fetch;
  let tokenValid = true;
  let currentAccount = "acc_alice";
  let loggedOutCalled = false;
  (globalThis as { fetch: typeof fetch }).fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const bearer = headers.get("Authorization");
    if (url.endsWith("/v1/bootstrap")) {
      return makeJsonResponse({
        version: "0.2.0",
        serverMode: "server",
        isMock: false,
        authMode: "account_hosted",
        capabilities: {},
        remoteStatus: {},
        profile: { userName: currentAccount === "acc_alice" ? "alice" : "bob", assistantName: "oka" },
      });
    }
    if (url.endsWith("/v1/auth/login")) {
      return makeJsonResponse({
        token: "tok_alice_1",
        account: {
          id: "acc_alice",
          username: "alice",
          role: "owner",
          enabled: true,
          workspaceId: "ws_alice",
          quota: { tokenLimit: 10000, tokenUsed: 200, tokenRemaining: 9800, unlimited: false },
          createdAt: 1,
          updatedAt: 1,
        },
        workspaceId: "ws_alice",
      });
    }
    if (url.endsWith("/v1/auth/logout")) {
      loggedOutCalled = true;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/v1/auth/me")) {
      if (!tokenValid || bearer !== "Bearer tok_alice_1") {
        return makeJsonResponse({ error: "unauthorized", code: "UNAUTHORIZED" }, 401);
      }
      return makeJsonResponse({
        authenticated: true,
        accountId: currentAccount,
        username: currentAccount === "acc_alice" ? "alice" : "bob",
        role: "owner",
        workspaceId: "ws_" + currentAccount,
        authMode: "account_hosted",
        modelConfigLocked: false,
        quota: { tokenLimit: 10000, tokenUsed: 200, tokenRemaining: 9800, unlimited: false },
      });
    }
    if (url.endsWith("/v1/chat/send")) {
      if (!tokenValid) return makeJsonResponse({ error: "expired", code: "UNAUTHORIZED" }, 401);
      return makeJsonResponse({ action: "started", messageId: "m1" });
    }
    if (url.endsWith("/v1/events")) {
      return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.includes("/v1/threads")) return makeJsonResponse({ items: [] });
    if (url.includes("/v1/chat/snapshot")) return makeJsonResponse({ messages: [], tasks: [], decisions: [] });
    if (url.includes("/v1/usage/report")) return makeJsonResponse({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
    if (url.includes("/v1/remote/status")) return makeJsonResponse({});
    if (url.includes("/v1/triage/policy")) return makeJsonResponse({ enabled: true, digestIntervalSec: 30, dedupeWindowSec: 60, quietHours: "", escalationPriority: "high" });
    if (url.includes("/v1/sandbox/policy")) return makeJsonResponse({ mode: "safe", workspaceAccess: "rw", networkAccess: "restricted", blockedDomains: [], allowShell: false });
    if (url.includes("/v1/models/routing")) return makeJsonResponse({ primary: { providerId: "hosted", modelId: "gpt-4.1" } });
    return makeJsonResponse([]);
  }) as typeof fetch;

  const store = new OkaStore();
  try {
    await store.connect();
    expect(store.authScreenVisible()).toBe(true);
    expect(store.connected()).toBe(false);
    expect(await store.login("alice", "pw123", "https://hosted.oka.test")).toBe(true);
    expect(store.authMode()).toBe("account");
    expect(store.authScreenVisible()).toBe(false);
    expect(store.scopedStorageKey("oka.library.spaces")).toBe("oka.library.spaces.acc_alice");

    // Partition cache key by account
    currentAccount = "acc_bob";
    await store.refreshAuthMe();
    expect(store.scopedStorageKey("oka.library.spaces")).toBe("oka.library.spaces.acc_bob");

    // Explicit logout clears data and calls /v1/auth/logout
    await store.logout();
    expect(loggedOutCalled).toBe(true);
    expect(store.authScreenVisible()).toBe(true);
    expect(store.connected()).toBe(false);

    // Re-login then suffer mid-session 401 expiry -> MUST show AuthGate, NEVER mock seed
    currentAccount = "acc_alice";
    expect(await store.login("alice", "pw123")).toBe(true);
    tokenValid = false;
    expect(await store.sendMessage("测试过期")).toBe(false);
    expect(store.authScreenVisible()).toBe(true);
    expect(store.authError()).toBe("登录已过期，请重新登录");
    expect(store.messages().some((m) => JSON.stringify(m).includes("Q4 核心渠道概览"))).toBe(false);
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("SSE events stream live updates, enforce reactionVersion order, and refresh quota without 65ms poll", async () => {
  await cleanClientStorage();
  const origFetch = globalThis.fetch;
  let tokenUsed = 120;
  let eventQuerySeen = "";
  let todosCount = 0;

  (globalThis as { fetch: typeof fetch }).fetch = (async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/v1/bootstrap")) {
      return makeJsonResponse({
        version: "0.2.0",
        serverMode: "server",
        isMock: false,
        authMode: "account_hosted",
        capabilities: {},
        remoteStatus: {},
        profile: { userName: "alice", assistantName: "oka" },
      });
    }
    if (url.endsWith("/v1/auth/me")) {
      return makeJsonResponse({
        authenticated: true,
        accountId: "acc_sse",
        username: "alice",
        role: "user",
        workspaceId: "ws_sse",
        authMode: "account_hosted",
        modelConfigLocked: true,
        quota: { tokenLimit: 1000, tokenUsed, tokenRemaining: 1000 - tokenUsed, unlimited: false },
      });
    }
    if (url.includes("/v1/events")) {
      eventQuerySeen = url;
      const enc = new TextEncoder();
      const frames = [
        `id: 10\nevent: hello\ndata: ${JSON.stringify({
          type: "hello",
          payload: { server_mode: "server", is_mock: false, capabilities: {}, active_task_ids: [], resyncRequired: true },
        })}\n\n`,
        `id: 11\nevent: oka\ndata: ${JSON.stringify({
          type: "thread.changed",
          payload: { thread_id: "srv_t1", action: "created", thread: { id: "srv_t1", title: "SSE新旁聊", updatedAt: 500 } },
        })}\n\n`,
        `id: 12\nevent: oka\ndata: ${JSON.stringify({
          type: "message.upsert",
          payload: {
            message: {
              id: "msg_sse_1",
              role: "assistant",
              status: "complete",
              createdAt: 600,
              threadId: "srv_t1",
              blocks: [{ type: "text", markdown: "实时推送完成" }],
              reactions: [],
            },
          },
        })}\n\n`,
        `id: 13\nevent: oka\ndata: ${JSON.stringify({
          type: "message.reaction",
          payload: {
            message_id: "msg_sse_1",
            thread_id: "srv_t1",
            reaction_version: 5,
            reactions: [{ emoji: "👍", count: 1, me: true }],
          },
        })}\n\n`,
        `id: 14\nevent: oka\ndata: ${JSON.stringify({
          type: "message.reaction",
          payload: {
            message_id: "msg_sse_1",
            thread_id: "srv_t1",
            reaction_version: 2,
            reactions: [{ emoji: "👎", count: 9, me: false }],
          },
        })}\n\n`,
        `id: 15\nevent: oka\ndata: ${JSON.stringify({
          type: "todo.changed",
          payload: { todo_id: "td_sse", action: "created" },
        })}\n\n`,
        `id: 16\nevent: oka\ndata: ${JSON.stringify({
          type: "artifact.published",
          payload: {
            artifact: { id: "art_sse", kind: "file", title: "live.txt", mime: "text/plain", taskTitle: "t", createdAt: 700, previewMode: "text" },
          },
        })}\n\n`,
        `id: 17\nevent: oka\ndata: ${JSON.stringify({
          type: "artifact.removed",
          payload: { artifact_id: "art_sse" },
        })}\n\n`,
      ];
      tokenUsed = 450;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const f of frames) controller.enqueue(enc.encode(f));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.endsWith("/v1/todos")) {
      todosCount += 1;
      return makeJsonResponse([{ id: "td_sse", title: "SSE新目标", status: "open", createdAt: 1 }]);
    }
    if (url.includes("/v1/threads")) return makeJsonResponse({ items: [] });
    if (url.includes("/v1/chat/snapshot")) return makeJsonResponse({ messages: [], tasks: [], decisions: [] });
    if (url.includes("/v1/usage/report")) return makeJsonResponse({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
    if (url.includes("/v1/remote/status")) return makeJsonResponse({});
    if (url.includes("/v1/triage/policy")) return makeJsonResponse({ enabled: true, digestIntervalSec: 30, dedupeWindowSec: 60, quietHours: "", escalationPriority: "high" });
    if (url.includes("/v1/sandbox/policy")) return makeJsonResponse({ mode: "safe", workspaceAccess: "rw", networkAccess: "restricted", blockedDomains: [], allowShell: false });
    if (url.includes("/v1/models/routing")) return makeJsonResponse({ primary: { providerId: "hosted", modelId: "gpt-4.1" } });
    return makeJsonResponse([]);
  }) as typeof fetch;

  await Storage.setItem("oka.auth.token", "tok_sse");
  await Storage.setItem("oka.serverUrl.v1", "http://127.0.0.1:7788");
  const store = new OkaStore();
  try {
    await store.connect();
    await new Promise((r) => setTimeout(r, 40));
    expect(eventQuerySeen).toContain("/v1/events");
    expect(store.threads().some((t) => t.id === "srv_t1" && t.title === "SSE新旁聊")).toBe(true);
    const msgs = store.messagesForThread("srv_t1");
    expect(msgs.some((m) => m.id === "msg_sse_1")).toBe(true);
    // Stale reaction_version 2 must NOT overwrite newer reaction_version 5
    expect(msgs.find((m) => m.id === "msg_sse_1")?.reactions).toEqual([{ emoji: "👍", count: 1, me: true }]);
    expect(todosCount).toBeGreaterThanOrEqual(2);
    expect(store.todos().some((t) => t.id === "td_sse")).toBe(true);
    expect(store.artifacts().some((a) => a.id === "art_sse")).toBe(false);
    expect(store.accountQuota()?.tokenRemaining).toBe(550);
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("50 MiB upload cap, BYOK upload privacy, idempotencyKey retry, and online vs read-only legacy threads", async () => {
  await cleanClientStorage();
  // 50 MiB boundary check in attachmentFiles.ts
  expect(await hasOriginal(VALID_HEX64, MAX_ATTACHMENT_BYTES)).toBe(false);
  let overRejected = false;
  try {
    await hasOriginal(VALID_HEX64, MAX_ATTACHMENT_BYTES + 1);
  } catch {
    overRejected = true;
  }
  expect(overRejected).toBe(true);

  await Storage.setItem("oka.side-chats.v1", JSON.stringify([
    {
      id: "legacy_old_1",
      title: "旧设备存档",
      updatedAt: 100,
      messages: [{ id: "lm_1", role: "user", status: "complete", createdAt: 100, blocks: [{ type: "text", markdown: "本地旧内容" }] }],
      tasks: [],
      decisions: [],
    },
  ]));

  const origFetch = globalThis.fetch;
  let uploadCalls = 0;
  let createThreadCalls = 0;
  const sentKeys: string[] = [];
  let sendAttempts = 0;
  let aroundCalledUrl = "";
  let searchCalledUrl = "";
  const serverMainMsgs: Array<{ id: string; role: string; status: string; createdAt: number; blocks: Array<{ type: string; markdown: string }> }> = [];

  (globalThis as { fetch: typeof fetch }).fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/v1/bootstrap")) {
      return makeJsonResponse({
        version: "0.2.0",
        serverMode: "server",
        isMock: false,
        authMode: "account_hosted",
        capabilities: {},
        remoteStatus: {},
        profile: { userName: "alice", assistantName: "oka" },
      });
    }
    if (url.endsWith("/v1/auth/me")) {
      return makeJsonResponse({
        authenticated: true,
        accountId: "acc_1",
        username: "alice",
        role: "owner",
        workspaceId: "ws_1",
        authMode: "account_hosted",
        modelConfigLocked: false,
        quota: { tokenLimit: 10000, tokenUsed: 0, tokenRemaining: 10000, unlimited: false },
      });
    }
    if (url.endsWith("/v1/uploads")) {
      uploadCalls += 1;
      return makeJsonResponse({ id: "up_1", name: "doc.txt", mime: "text/plain", size: 5, url: "/v1/uploads/up_1" });
    }
    if (url.endsWith("/v1/threads") && init?.method === "POST") {
      createThreadCalls += 1;
      return makeJsonResponse({ id: "srv_new", title: "云端新旁聊", updatedAt: 999 });
    }
    if (url.includes("/v1/threads/srv_new/messages?around=")) {
      aroundCalledUrl = url;
      return makeJsonResponse({
        items: [{ id: "around_msg", role: "assistant", status: "complete", createdAt: 10, threadId: "srv_new", blocks: [{ type: "text", markdown: "定位到的历史" }] }],
      });
    }
    if (url.includes("/v1/search?")) {
      searchCalledUrl = url;
      return makeJsonResponse({
        items: [{ type: "message", title: "云端新旁聊", snippet: "命中内容", threadId: "srv_new", messageId: "around_msg", updatedAt: 10 }],
      });
    }
    if (url.endsWith("/v1/chat/send")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { idempotencyKey?: string };
      if (body.idempotencyKey) sentKeys.push(body.idempotencyKey);
      sendAttempts += 1;
      if (sendAttempts === 1) return makeJsonResponse({ error: "busy" }, 503);
      if (sendAttempts === 2) {
        serverMainMsgs.push({ id: "m_ok", role: "user", status: "complete", createdAt: 100, blocks: [{ type: "text", markdown: "重试消息" }] });
        return makeJsonResponse({ action: "started", messageId: "m_ok" });
      }
      return makeJsonResponse({ action: "duplicate", messageId: "m_ok" });
    }
    if (url.includes("/v1/events")) {
      return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.includes("/v1/threads")) return makeJsonResponse({ items: [] });
    if (url.includes("/v1/chat/snapshot")) return makeJsonResponse({ messages: url.includes("threadId=") ? [] : serverMainMsgs, tasks: [], decisions: [] });
    if (url.includes("/v1/usage/report")) return makeJsonResponse({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
    if (url.includes("/v1/remote/status")) return makeJsonResponse({});
    if (url.includes("/v1/triage/policy")) return makeJsonResponse({ enabled: true, digestIntervalSec: 30, dedupeWindowSec: 60, quietHours: "", escalationPriority: "high" });
    if (url.includes("/v1/sandbox/policy")) return makeJsonResponse({ mode: "safe", workspaceAccess: "rw", networkAccess: "restricted", blockedDomains: [], allowShell: false });
    if (url.includes("/v1/models/routing")) return makeJsonResponse({ primary: { providerId: "hosted", modelId: "gpt-4.1" } });
    return makeJsonResponse([]);
  }) as typeof fetch;

  await Storage.setItem("oka.auth.token", "tok_1");
  const store = new OkaStore();
  try {
    await store.connect();
    // Legacy thread stays read-only and is never auto-uploaded
    expect(createThreadCalls).toBe(0);
    expect(store.isLegacyReadOnlyThread("legacy_old_1")).toBe(true);
    expect(store.legacyThreads().some((t) => t.id === "legacy_old_1")).toBe(true);
    store.selectThread("legacy_old_1");
    expect(await store.sendMessage("试图写入旧存档")).toBe(false);
    expect(store.toast()).toContain("只读");

    // 50 MiB check on uploadFile
    const tooBig = new File(["x"], "huge.bin");
    Object.defineProperty(tooBig, "size", { value: MAX_ATTACHMENT_BYTES + 1 });
    expect(await store.uploadFile(tooBig)).toBeNull();
    expect(store.toast()).toContain("50 MB");

    // Hosted upload goes to /v1/uploads
    store.selectThread("main");
    const small = new File(["hello"], "doc.txt", { type: "text/plain" });
    const receipt = await store.uploadFile(small);
    expect(receipt?.url).toBe("/v1/uploads/up_1");
    expect(uploadCalls).toBe(1);

    // Retry reuses same idempotencyKey; duplicate avoids phantom bubble
    expect(await store.sendMessage("重试消息")).toBe(false);
    expect(await store.sendMessage("重试消息")).toBe(true);
    expect(sentKeys[0]).toBeTruthy();
    expect(sentKeys[1]).toBe(sentKeys[0]);
    const countBeforeDup = store.messagesForThread("main").filter((m) => m.id === "m_ok").length;
    expect(await store.sendMessage("幂等重放", [], undefined, { idempotencyKey: sentKeys[0] })).toBe(true);
    expect(store.messagesForThread("main").filter((m) => m.id === "m_ok")).toHaveLength(countBeforeDup);

    // Server thread creation + jumpToMessage(?around=) + workspace search
    const created = await store.createServerThread("云端新旁聊");
    expect(created?.id).toBe("srv_new");
    expect(createThreadCalls).toBe(1);
    await store.jumpToMessage("srv_new", "around_msg");
    expect(aroundCalledUrl).toContain("/v1/threads/srv_new/messages?around=around_msg");
    expect(store.jumpMessageId()).toBe("around_msg");
    const hits = await store.searchWorkspace("命中");
    expect(searchCalledUrl).toContain("/v1/search?");
    expect(hits).toHaveLength(1);

    // BYOK mode pointing at remote non-local URL keeps attachments strictly local
    await store.setServerUrl("https://remote-byok.example.com");
    await store.skipToByok();
    const beforeLocalUpload = uploadCalls;
    const localRef = await store.uploadFile(small);
    expect(localRef?.id).toMatch(/^file_/);
    expect(localRef?.url).toBeUndefined();
    expect(uploadCalls).toBe(beforeLocalUpload);
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("hydrates existing server thread when SSE is connected, handles split CRLF frames, clears identity on logout, and authenticates media preview", async () => {
  await cleanClientStorage();
  const origFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let existingSnapshotCalls = 0;
  let imageDownloadAuthHeader = "";

  (globalThis as { fetch: typeof fetch }).fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const authHeader =
      init?.headers instanceof Headers
        ? init.headers.get("Authorization") ?? ""
        : ((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
    if (url.endsWith("/v1/bootstrap")) {
      return makeJsonResponse({
        version: "0.2.0",
        serverMode: "server",
        isMock: false,
        authMode: "account_hosted",
        capabilities: {},
        remoteStatus: {},
      });
    }
    if (url.endsWith("/v1/auth/me")) {
      return makeJsonResponse({
        authenticated: true,
        accountId: "acc_hdr",
        username: "hdr_user",
        role: "admin",
        workspaceId: "ws_hdr",
        authMode: "account_hosted",
        modelConfigLocked: true,
        quota: { tokenLimit: 1000, tokenUsed: 200, tokenRemaining: 800, unlimited: false },
      });
    }
    if (url.includes("/v1/threads") && !url.includes("/messages")) {
      return makeJsonResponse({
        items: [{ id: "srv_existing", title: "已有云端旁聊", updatedAt: 500 }],
      });
    }
    if (url.includes("/v1/chat/snapshot?threadId=srv_existing")) {
      existingSnapshotCalls += 1;
      return makeJsonResponse({
        messages: [
          {
            id: "msg_existing_1",
            role: "assistant",
            status: "complete",
            createdAt: 500,
            threadId: "srv_existing",
            blocks: [{ type: "text", markdown: "延迟加载的旁聊正文" }],
          },
        ],
        tasks: [],
        decisions: [],
      });
    }
    if (url.includes("/v1/chat/snapshot")) {
      return makeJsonResponse({
        messages: [
          {
            id: "msg_wait",
            role: "user",
            status: "complete",
            createdAt: 100,
            taskId: "tsk_fail",
            blocks: [{ type: "text", markdown: "触发任务" }],
          },
        ],
        tasks: [],
        decisions: [],
      });
    }
    if (url.endsWith("/v1/artifacts/art_img_srv/preview")) {
      // Simulate real Rust oka-server DocumentPreviewPayload: no imageUrl on image mode
      return makeJsonResponse({ artifactId: "art_img_srv", mode: "image" });
    }
    if (url.endsWith("/v1/artifacts/art_img_srv/download")) {
      imageDownloadAuthHeader = authHeader;
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (url.includes("/v1/events")) {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          c.enqueue(encoder.encode('id: 1\r\ndata: {"type":"hello","payload":{"server_mode":"server","is_mock":false,"capabilities":{}}}\r\n\r'));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.endsWith("/v1/auth/logout")) return new Response(null, { status: 204 });
    if (url.includes("/v1/usage/report")) return makeJsonResponse({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
    if (url.includes("/v1/remote/status")) return makeJsonResponse({});
    if (url.includes("/v1/triage/policy")) return makeJsonResponse({ enabled: true, digestIntervalSec: 30, dedupeWindowSec: 60, quietHours: "", escalationPriority: "high" });
    if (url.includes("/v1/sandbox/policy")) return makeJsonResponse({ mode: "safe", workspaceAccess: "rw", networkAccess: "restricted", blockedDomains: [], allowShell: false });
    if (url.includes("/v1/models/routing")) return makeJsonResponse({ primary: { providerId: "hosted", modelId: "gpt-4.1" } });
    return makeJsonResponse([]);
  }) as typeof fetch;

  await Storage.setItem("oka.auth.token", "tok_hdr");
  const store = new OkaStore();
  const waitUntil = async (pred: () => boolean, ms = 1500) => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > ms) throw new Error("waitUntil timeout");
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  try {
    await store.connect();
    await waitUntil(() => store.sseConnected());

    // Account scoping & awaitingReply before task failure
    expect(store.scopedStorageKey("k")).toBe("k.acc_hdr");
    expect(store.awaitingReply()).toBe(true);

    // Selecting a pre-existing server side chat while SSE is already connected MUST hydrate its messages
    store.selectThread("srv_existing");
    await waitUntil(() => store.messages().some((m) => m.id === "msg_existing_1"));
    expect(existingSnapshotCalls).toBe(1);

    // Split CRLF chunk boundary emits second event and stops awaitingReply on terminal failed task
    store.selectThread("main");
    controller!.enqueue(
      encoder.encode(
        '\nid: 2\r\ndata: {"type":"task.progress","payload":{"task":{"taskId":"tsk_fail","title":"t","state":"failed"}}}\r\n\r\n',
      ),
    );
    await waitUntil(() => !store.awaitingReply());
    controller!.close();

    // Server image artifact preview fetches authenticated bytes cleanly
    const preview = await store.previewArtifact({
      id: "art_img_srv",
      kind: "image",
      title: "chart.png",
      taskId: "t1",
      taskTitle: "t",
      relPath: "chart.png",
      mime: "image/png",
      size: 4,
      previewMode: "image",
      downloadUrl: "/v1/artifacts/art_img_srv/download",
      createdAt: 10,
    });
    expect(preview.mode).toBe("image");
    expect(preview.imageUrl).toMatch(/^blob:/);
    expect(imageDownloadAuthHeader).toBe("Bearer tok_hdr");
    store.releasePreviewUrl(preview.imageUrl);

    // Logout clears stale identity/quota/lock metadata
    await store.logout();
    expect(store.accountRole()).toBeNull();
    expect(store.accountQuota()).toBeNull();
    expect(store.isModelConfigLocked()).toBe(false);
    expect(store.bootstrap().accountId).toBeUndefined();
    expect(store.bootstrap().workspaceId).toBeUndefined();
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("subpath baseUrl preserves path prefix on authenticated reads and rejects cross-origin or empty download URLs", async () => {
  await cleanClientStorage();
  const origFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];

  (globalThis as { fetch: typeof fetch }).fetch = (async (input: string | URL | { url: string }) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetchedUrls.push(url);
    if (url.endsWith("/v1/bootstrap")) {
      return makeJsonResponse({
        version: "0.2.0",
        serverMode: "server",
        isMock: false,
        authMode: "account_hosted",
        accountId: "acc_sp",
        role: "user",
        modelConfigLocked: true,
        capabilities: {},
        remoteStatus: {},
        profile: { userName: "sp", assistantName: "oka" },
      });
    }
    if (url.endsWith("/v1/auth/me")) {
      return makeJsonResponse({
        authenticated: true,
        accountId: "acc_sp",
        username: "sp",
        role: "user",
        workspaceId: "ws_sp",
        authMode: "account_hosted",
        modelConfigLocked: true,
        quota: { tokenLimit: 1000, tokenUsed: 0, tokenRemaining: 1000, unlimited: false },
      });
    }
    if (url.includes("/v1/chat/snapshot")) {
      return makeJsonResponse({
        restoredMessageIds: [],
        messages: [
          {
            id: "m_sp_1",
            role: "assistant",
            status: "complete",
            createdAt: 10,
            threadId: "main",
            blocks: [
              {
                type: "artifact",
                artifact_id: "art_ok",
                title: "ok.bin",
                kind: "file",
                mime: "application/octet-stream",
                size: 3,
              },
              {
                type: "artifact",
                artifact_id: "art_empty",
                title: "empty.bin",
                kind: "file",
                mime: "application/octet-stream",
                size: 12 * 1024 * 1024,
              },
            ],
          },
        ],
        tasks: [],
        decisions: [],
      });
    }
    if (url.endsWith("/v1/artifacts")) {
      return makeJsonResponse([
        {
          id: "art_ok",
          taskId: "t1",
          taskTitle: "t",
          kind: "file",
          title: "ok.bin",
          relPath: "ok.bin",
          mime: "application/octet-stream",
          size: 3,
          previewMode: "download_only",
          downloadUrl: "/v1/artifacts/art_ok/download",
          createdAt: 1,
          threadId: "main",
          messageId: "m_sp_1",
        },
        {
          id: "art_empty",
          taskId: "t1",
          taskTitle: "t",
          kind: "file",
          title: "empty.bin",
          relPath: "empty.bin",
          mime: "application/octet-stream",
          size: 12 * 1024 * 1024,
          previewMode: "download_only",
          downloadUrl: "",
          createdAt: 2,
          threadId: "main",
          messageId: "m_sp_1",
        },
      ]);
    }
    if (url.endsWith("/v1/artifacts/art_ok/download")) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (url.includes("/v1/events")) {
      return new Response(new ReadableStream({ start(c) { c.close(); } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.includes("/v1/remote/status")) return makeJsonResponse({});
    if (url.includes("/v1/usage/report")) return makeJsonResponse({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
    if (url.includes("/v1/triage/policy")) return makeJsonResponse({ enabled: true, digestIntervalSec: 30, dedupeWindowSec: 60, quietHours: "", escalationPriority: "high" });
    if (url.includes("/v1/sandbox/policy")) return makeJsonResponse({ mode: "safe", workspaceAccess: "rw", networkAccess: "restricted", blockedDomains: [], allowShell: false });
    if (url.includes("/v1/models/routing")) return makeJsonResponse({ primary: { providerId: "hosted", modelId: "gpt-4.1" } });
    return makeJsonResponse([]);
  }) as typeof fetch;

  await Storage.setItem("oka.serverUrl.v1", "https://portal.example.com/oka");
  await Storage.setItem("oka.auth.token", "tok_sp");
  const store = new OkaStore();
  try {
    await store.connect();
    const okBytes = await store.readArtifactBytes({
      id: "art_ok",
      kind: "file",
      title: "ok.bin",
      taskId: "t1",
      taskTitle: "t",
      relPath: "ok.bin",
      mime: "application/octet-stream",
      size: 3,
      previewMode: "download_only",
      downloadUrl: "/v1/artifacts/art_ok/download",
      createdAt: 1,
    });
    expect(okBytes?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetchedUrls).toContain("https://portal.example.com/oka/v1/artifacts/art_ok/download");

    const beforeCount = fetchedUrls.length;
    await store.downloadArtifact({
      id: "art_empty",
      kind: "file",
      title: "empty.bin",
      taskId: "t1",
      taskTitle: "t",
      relPath: "empty.bin",
      mime: "application/octet-stream",
      size: 12 * 1024 * 1024,
      previewMode: "download_only",
      downloadUrl: "",
      createdAt: 2,
    });
    expect(store.toast()).toBe("当前文件暂无可下载链接");

    for (const bad of ["", "   ", "https://evil.example.com/v1/artifacts/x/download", "//evil.example.com/x", "/\\evil.example.com/x"]) {
      const denied = await store.readArtifactBytes({
        id: "art_bad",
        kind: "file",
        title: "bad.bin",
        taskId: "t1",
        taskTitle: "t",
        relPath: "bad.bin",
        mime: "application/octet-stream",
        size: 3,
        previewMode: "download_only",
        downloadUrl: bad,
        createdAt: 1,
      });
      expect(denied).toBeNull();
    }
    expect(fetchedUrls).toHaveLength(beforeCount);
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("attachEmbedMessageListener binds accessible same-origin parent windows and skips cross-origin parents safely", async () => {
  await cleanClientStorage();
  const g = globalThis as unknown as { window?: unknown };
  const hadWindow = "window" in g;
  const origWindow = g.window;
  const childListeners: Array<(e: unknown) => void> = [];
  const parentListeners: Array<(e: unknown) => void> = [];
  const crossOriginParent = {
    get location() {
      throw new DOMException("Blocked cross-origin access", "SecurityError");
    },
    addEventListener() {
      throw new Error("should not attach to cross-origin parent");
    },
  };
  const sameOriginOuterWin = {
    location: { href: "http://127.0.0.1:7788/" },
    parent: crossOriginParent,
    addEventListener(_t: string, fn: (e: unknown) => void) {
      parentListeners.push(fn);
    },
    removeEventListener(_t: string, fn: (e: unknown) => void) {
      const idx = parentListeners.indexOf(fn);
      if (idx >= 0) parentListeners.splice(idx, 1);
    },
  };
  const innerNshWin = {
    location: { href: "about:blank" },
    parent: sameOriginOuterWin,
    addEventListener(_t: string, fn: (e: unknown) => void) {
      childListeners.push(fn);
    },
    removeEventListener(_t: string, fn: (e: unknown) => void) {
      const idx = childListeners.indexOf(fn);
      if (idx >= 0) childListeners.splice(idx, 1);
    },
  };
  g.window = innerNshWin;
  const store = new OkaStore();
  try {
    expect(childListeners).toHaveLength(1);
    expect(parentListeners).toHaveLength(1);
    parentListeners[0]({ data: { type: "oka:embed-token", token: "emb_outer_win" } });
    expect(store.isEmbedSession()).toBe(true);
    expect(store.hasAuthToken()).toBe(true);
  } finally {
    store.dispose();
    expect(childListeners).toHaveLength(0);
    expect(parentListeners).toHaveLength(0);
    if (hadWindow) g.window = origWindow;
    else delete g.window;
    await cleanClientStorage();
  }
});

test("joinProviderUrl normalizes trailing slashes, /v1 suffixes, and full endpoints without double /v1", () => {
  expect(joinProviderUrl("https://api.openai.com", "/v1/responses")).toBe("https://api.openai.com/v1/responses");
  expect(joinProviderUrl("https://api.openai.com/", "/v1/responses")).toBe("https://api.openai.com/v1/responses");
  expect(joinProviderUrl("https://api.openai.com/v1", "/v1/responses")).toBe("https://api.openai.com/v1/responses");
  expect(joinProviderUrl("https://api.openai.com/v1/", "/v1/responses")).toBe("https://api.openai.com/v1/responses");
  expect(joinProviderUrl("https://api.openai.com/v1/responses", "/v1/responses")).toBe("https://api.openai.com/v1/responses");
  expect(joinProviderUrl("https://api.anthropic.com", "/v1/messages")).toBe("https://api.anthropic.com/v1/messages");
  expect(joinProviderUrl("https://api.anthropic.com/v1", "/v1/messages")).toBe("https://api.anthropic.com/v1/messages");
  expect(joinProviderUrl("https://api.anthropic.com/v1/", "/v1/messages")).toBe("https://api.anthropic.com/v1/messages");
  expect(joinProviderUrl("https://api.deepseek.com/anthropic", "/v1/messages")).toBe("https://api.deepseek.com/anthropic/v1/messages");
  expect(joinProviderUrl("https://api.deepseek.com/v1", "/v1/chat/completions")).toBe("https://api.deepseek.com/v1/chat/completions");
  expect(joinProviderUrl("https://api.deepseek.com", "/v1/models")).toBe("https://api.deepseek.com/v1/models");
  expect(joinProviderUrl("https://api.openai.com/v1/chat/completions", "/v1/models")).toBe("https://api.openai.com/v1/models");
  expect(joinProviderUrl("https://api.openai.com/v1/models", "/v1/chat/completions")).toBe("https://api.openai.com/v1/chat/completions");
  expect(joinProviderUrl("https://open.bigmodel.cn/api/paas/v4", "/v1/chat/completions")).toBe("https://open.bigmodel.cn/api/paas/v4/chat/completions");
  expect(joinProviderUrl("https://generativelanguage.googleapis.com/v1beta/openai", "/v1/chat/completions")).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
});

test("releaseBuild isolates legacy offline mock storage, never calls localReply/localDecision, and opens BYOK modal on skipToByok", async () => {
  await cleanClientStorage();
  // Seed legacy dev/mock keys in Storage to simulate leftover %LOCALAPPDATA% from mock/test runs
  await Storage.setItem(
    "oka.offline.v1",
    JSON.stringify({
      chat: {
        messages: [{ id: "legacy_q4", role: "assistant", status: "complete", createdAt: 1, blocks: [{ type: "text", markdown: "Q4 核心渠道概览" }] }],
        tasks: [{ taskId: "t_q4", title: "Q4 报告", state: "done", stepLabel: "完成", updatedAt: 1 }],
        decisions: [],
      },
      artifacts: [{ id: "art_legacy", taskId: "t_q4", taskTitle: "Q4", kind: "file", title: "Q4 运营复盘报告.pdf", relPath: "q4.pdf", mime: "application/pdf", size: 100, previewMode: "pdf_pages", downloadUrl: "", createdAt: 1 }],
      schedules: [{ id: "sch_legacy", title: "旧日程", prompt: "x", kind: "daily", expression: "08:00", timezone: "Asia/Shanghai", status: "active" }],
      todos: [{ id: "todo_legacy", title: "旧待办", status: "open" }],
      watchers: [],
    }),
  );
  await Storage.setItem(
    "oka.side-chats.v1",
    JSON.stringify([{ id: "side_legacy", title: "旧旁聊", updatedAt: 1, messages: [], tasks: [], decisions: [] }]),
  );

  const origFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;

  const store = new OkaStore({ releaseBuild: true });
  try {
    expect(store.releaseBuild).toBe(true);
    expect(store.bootstrap()).toEqual(emptyReleaseBootstrap());
    expect(store.bootstrap().isMock).toBe(false);
    expect(store.bootstrap().remoteStatus.lanAddresses).toEqual([]);
    expect(store.messages()).toEqual([]);
    expect(store.artifacts()).toEqual([]);
    expect(store.todos()).toEqual([]);
    expect(store.schedules()).toEqual([]);
    expect(store.providers()).toEqual([]);
    expect(store.usage()).toMatchObject({ totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 });
    expect(store.authScreenVisible()).toBe(true);

    // Connect fails -> stays on AuthGate with ZERO mock Q4 data
    await store.connect();
    expect(store.connected()).toBe(false);
    expect(store.authScreenVisible()).toBe(true);
    expect(store.bootstrap().isMock).toBe(false);
    expect(store.messages()).toEqual([]);
    expect(store.threads().some((t) => t.id === "side_legacy")).toBe(false);

    // Skip to standalone Direct-BYOK -> still ZERO mock data, auto-opens ByokModelModal
    await store.skipToByok();
    expect(store.connected()).toBe(false);
    expect(store.authMode()).toBe("byok");
    expect(store.authScreenVisible()).toBe(false);
    expect(store.bootstrap().isMock).toBe(false);
    expect(store.byokModalOpen()).toBe(true);
    expect(store.messages()).toEqual([]);

    // Sending without configured provider NEVER calls localReply / localDecision / goalTurn
    expect(await store.sendMessage("给我几个方案")).toBe(false);
    expect(store.toast()).toBe("请先配置模型 API Key");
    expect(store.byokModalOpen()).toBe(true);
    expect(store.messages()).toEqual([]);
    expect(store.decisions()).toEqual([]);
    expect(store.todos()).toEqual([]);
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("Standalone Direct-BYOK: provider CRUD without key leakage, real protocol probes, SSE streaming (Completions/Responses/Anthropic), stopChat abort, usage & reload", async () => {
  await cleanClientStorage();
  const origFetch = globalThis.fetch;
  const encoder = new TextEncoder();

  const requestsSeen: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
  let mode: "completions" | "responses" | "anthropic" | "probe_401" | "probe_net_err" | "error_500" | "abort_stream" = "completions";
  let abortControllerResolve: (() => void) | null = null;
  let streamControllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let abortedFlag = false;

  (globalThis as { fetch: typeof fetch }).fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const hdrObj: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      hdrObj[k.toLowerCase()] = v;
    });
    const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requestsSeen.push({ url, method, headers: hdrObj, body: parsedBody });

    if (url.startsWith("http://127.0.0.1:7788")) {
      throw new TypeError("connect ECONNREFUSED 127.0.0.1:7788");
    }

    if (mode === "probe_net_err") {
      throw new TypeError("Failed to fetch");
    }
    if (mode === "probe_401") {
      return makeJsonResponse({ error: { message: "Invalid API key" } }, 401);
    }
    if (mode === "error_500") {
      return makeJsonResponse({ error: { message: "upstream overloaded" } }, 500);
    }

    // Probe endpoints
    if (url === "https://api.deepseek.com/v1/models" && method === "GET") {
      return makeJsonResponse({ data: [{ id: "deepseek-chat" }] }, 200);
    }
    if (url === "https://api.openai.com/v1/responses" && method === "POST" && parsedBody?.stream === false) {
      return makeJsonResponse({ id: "resp_probe", status: "completed" }, 200);
    }
    if (url === "https://api.anthropic.com/v1/messages" && method === "POST" && parsedBody?.stream === false) {
      return makeJsonResponse({ id: "msg_probe", type: "message" }, 200);
    }

    // Streaming endpoints
    if (url === "https://api.deepseek.com/v1/chat/completions" && method === "POST") {
      if (mode === "abort_stream") {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            streamControllerRef = c;
            c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n'));
            abortControllerResolve?.();
          },
        });
        init?.signal?.addEventListener("abort", () => {
          abortedFlag = true;
          try {
            streamControllerRef?.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"不该出现的后续"}}]}\n\n'));
            streamControllerRef?.close();
          } catch {
            // ignore
          }
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const frames = [
        'data: {"choices":[{"delta":{"reasoning_content":"先分析需求。"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"这是 DeepSeek 直连回复。"}}]}\n\n',
        'data: {"usage":{"prompt_tokens":120,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":20}}}\n\n',
        "data: [DONE]\n\n",
      ];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (const f of frames) c.enqueue(encoder.encode(f));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }

    if (url === "https://api.openai.com/v1/responses" && method === "POST" && parsedBody?.stream === true) {
      const frames = [
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"思考中"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"OpenAI "}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Responses 完成。"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":200,"output_tokens":50,"input_tokens_details":{"cached_tokens":40}}}}\n\n',
      ];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (const f of frames) c.enqueue(encoder.encode(f));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }

    if (url === "https://api.anthropic.com/v1/messages" && method === "POST" && parsedBody?.stream === true) {
      const frames = [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":80,"cache_read_input_tokens":10,"output_tokens":1}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Claude 推理"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Claude 直连成功。"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":25}}\n\n',
      ];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (const f of frames) c.enqueue(encoder.encode(f));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }

    return makeJsonResponse({ error: "unexpected mock url " + url }, 404);
  }) as typeof fetch;

  const waitUntil = async (pred: () => boolean, ms = 2000) => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > ms) throw new Error("waitUntil timeout");
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  const store = new OkaStore({ releaseBuild: true });
  try {
    await store.connect();
    await store.skipToByok();
    expect(store.byokModalOpen()).toBe(true);

    // 1. Upsert DeepSeek / OpenAI Completions provider -> key MUST NOT leak into providers() or Storage providers JSON
    const dsRes = await store.upsertProvider({
      id: "ds",
      name: "DeepSeek",
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/",
      apiKey: "sk-ds-secret",
      enabled: true,
      models: [{ id: "deepseek-chat", label: "DeepSeek Chat", contextWindow: 128000 }],
    });
    expect(dsRes.ok).toBe(true);
    if (dsRes.ok) {
      expect(dsRes.provider.hasKey).toBe(true);
      expect((dsRes.provider as unknown as { apiKey?: string }).apiKey).toBeUndefined();
    }
    const storedProvidersJson = await Storage.getItem("oka.byok.providers.v1");
    expect(storedProvidersJson).toBeTruthy();
    expect(storedProvidersJson).not.toContain("sk-ds-secret");
    expect(await Storage.getItem("oka.byok.keys.v1")).toContain("sk-ds-secret");

    // Editing without apiKey keeps old key
    const editRes = await store.upsertProvider({
      id: "ds",
      name: "DeepSeek Pro",
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      enabled: true,
      models: [{ id: "deepseek-chat", label: "DeepSeek Chat", contextWindow: 128000 }],
    });
    expect(editRes.ok && editRes.provider.hasKey && editRes.provider.name === "DeepSeek Pro").toBe(true);

    // Probe DeepSeek (200, 401, network error)
    expect(await store.testProvider("ds")).toMatchObject({ ok: true, status: 200 });
    mode = "probe_401";
    const probe401 = await store.testProvider("ds");
    expect(probe401.ok).toBe(false);
    expect(probe401.status).toBe(401);
    expect(probe401.message).toContain("认证失败 (401)");
    mode = "probe_net_err";
    const probeNet = await store.testProvider("ds");
    expect(probeNet.ok).toBe(false);
    expect(probeNet.message).toContain("无法连接接口");
    mode = "completions";

    // Route to DeepSeek & send message WITH text attachment + reply quote
    expect((await store.updateRouting({ primary: { providerId: "ds", modelId: "deepseek-chat" } })).ok).toBe(true);
    const txtFile = new File(["季度目标：增长20%"], "notes.txt", { type: "text/plain" });
    const attRef = await store.uploadFile(txtFile);
    expect(attRef).toBeTruthy();
    expect(await store.sendMessage("总结附件", [attRef!])).toBe(true);
    await waitUntil(() => !store.generating() && store.messages().length === 2);

    const dsReply = store.messages()[1];
    expect(dsReply.status).toBe("complete");
    expect(dsReply.thinking).toBe("先分析需求。");
    expect(dsReply.blocks[0]).toEqual({ type: "text", markdown: "你好，这是 DeepSeek 直连回复。" });
    const dsReq = requestsSeen.find((r) => r.url === "https://api.deepseek.com/v1/chat/completions")!;
    expect(dsReq.headers.authorization).toBe("Bearer sk-ds-secret");
    expect(JSON.stringify(dsReq.body)).toContain("季度目标：增长20%");
    expect(store.usage()).toMatchObject({ totalInputTokens: 100, totalOutputTokens: 30, totalCacheReadTokens: 20 });

    // 2. OpenAI Responses provider + probe + reply quote + SSE streaming
    await store.upsertProvider({
      id: "oai",
      name: "OpenAI",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-oai-secret",
      enabled: true,
      models: [{ id: "gpt-4.1", label: "GPT-4.1", contextWindow: 1000000 }],
    });
    expect(await store.testProvider("oai")).toMatchObject({ ok: true, status: 200 });
    await store.updateRouting({ primary: { providerId: "oai", modelId: "gpt-4.1" } });
    mode = "responses";
    expect(await store.sendMessage("继续分析", [], dsReply.id)).toBe(true);
    await waitUntil(() => !store.generating() && store.messages().length === 4);
    expect(store.messages()[3]).toMatchObject({
      status: "complete",
      thinking: "思考中",
      blocks: [{ type: "text", markdown: "OpenAI Responses 完成。" }],
    });
    const respReq = requestsSeen.find((r) => r.url === "https://api.openai.com/v1/responses" && (r.body as { stream?: boolean })?.stream === true)!;
    expect(JSON.stringify(respReq.body)).toContain("[引用消息]: 你好，这是 DeepSeek 直连回复。");
    expect(store.usage()).toMatchObject({ totalInputTokens: 260, totalOutputTokens: 80, totalCacheReadTokens: 60 });

    // 3. Anthropic Messages provider (without /v1 on baseUrl) + probe + SSE streaming
    await store.upsertProvider({
      id: "ant",
      name: "Claude",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-secret",
      enabled: true,
      models: [{ id: "claude-sonnet-4-20250514", label: "Claude", contextWindow: 200000 }],
    });
    expect(await store.testProvider("ant")).toMatchObject({ ok: true, status: 200 });
    await store.updateRouting({ primary: { providerId: "ant", modelId: "claude-sonnet-4-20250514" } });
    mode = "anthropic";
    expect(await store.sendMessage("用 Claude 回答")).toBe(true);
    await waitUntil(() => !store.generating() && store.messages().length === 6);
    expect(store.messages()[5]).toMatchObject({
      status: "complete",
      thinking: "Claude 推理",
      blocks: [{ type: "text", markdown: "Claude 直连成功。" }],
    });
    const antReq = requestsSeen.find((r) => r.url === "https://api.anthropic.com/v1/messages" && (r.body as { stream?: boolean })?.stream === true)!;
    expect(antReq.headers["x-api-key"]).toBe("sk-ant-secret");
    expect(antReq.headers["anthropic-version"]).toBe("2023-06-01");
    expect(store.usage()).toMatchObject({ totalInputTokens: 340, totalOutputTokens: 105, totalCacheReadTokens: 70 });

    // 4. Mid-stream stopChat() aborts fetch, keeps partial text, ignores late chunks
    await store.updateRouting({ primary: { providerId: "ds", modelId: "deepseek-chat" } });
    mode = "abort_stream";
    const firstChunkReady = new Promise<void>((resolve) => {
      abortControllerResolve = resolve;
    });
    expect(await store.sendMessage("流式中断测试")).toBe(true);
    await firstChunkReady;
    await waitUntil(() => store.messages().at(-1)?.blocks[0]?.type === "text");
    await store.stopChat();
    expect(abortedFlag).toBe(true);
    expect(store.generating()).toBe(false);
    expect(store.messages().at(-1)).toMatchObject({
      status: "stopped",
      blocks: [{ type: "text", markdown: "第一段" }],
    });

    // 5. Upstream 500 error surfaces cleanly as status: "error"
    mode = "error_500";
    expect(await store.sendMessage("触发错误")).toBe(true);
    await waitUntil(() => !store.generating() && store.messages().at(-1)?.status === "error");
    expect(JSON.stringify(store.messages().at(-1)?.blocks)).toContain("500");
    expect(store.toast()).toContain("500");

    // 6. deleteProvider clears routing if pointed there
    expect(await store.deleteProvider("ds")).toBe(true);
    expect(store.providers().some((p) => p.id === "ds")).toBe(false);
    expect(store.routing()).toBeNull();
    await store.updateRouting({ primary: { providerId: "ant", modelId: "claude-sonnet-4-20250514" } });

    store.dispose();

    // 7. Reopen release store -> restores Standalone Direct-BYOK Mode directly without AuthGate or ByokModal or Q4 seeds
    const reopened = new OkaStore({ releaseBuild: true });
    try {
      await reopened.connect();
      expect(reopened.authScreenVisible()).toBe(false);
      expect(reopened.byokModalOpen()).toBe(false);
      expect(reopened.authMode()).toBe("byok");
      expect(reopened.bootstrap().isMock).toBe(false);
      expect(reopened.providers().map((p) => p.id)).toEqual(["oai", "ant"]);
      expect(reopened.providers().every((p) => p.hasKey && !("apiKey" in p))).toBe(true);
      expect(reopened.routing()?.primary).toEqual({ providerId: "ant", modelId: "claude-sonnet-4-20250514" });
      expect(reopened.usage()).toMatchObject({ totalInputTokens: 340, totalOutputTokens: 105, totalCacheReadTokens: 70 });
      expect(reopened.messages().some((m) => JSON.stringify(m).includes("你好，这是 DeepSeek 直连回复。"))).toBe(true);
      expect(reopened.messages().some((m) => JSON.stringify(m).includes("Q4 核心渠道概览"))).toBe(false);
    } finally {
      reopened.dispose();
    }
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("Standalone Direct-BYOK edge cases: skipToByok keeps AuthGate during slow probe, settles stale streaming on reload, survives corrupt side-chats, and handles HTML probe / empty SSE / non-SSE text/plain / mid-stream error", async () => {
  await cleanClientStorage();
  const origFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  let mode: "slow_503" | "probe_html" | "resp_output_arr" | "plain_text_json" | "empty_sse" | "midstream_err" = "slow_503";
  let releaseBootstrap!: () => void;

  (globalThis as { fetch: typeof fetch }).fetch = (async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/v1/bootstrap")) {
      if (mode === "slow_503") {
        await new Promise<void>((r) => {
          releaseBootstrap = r;
        });
      }
      return makeJsonResponse({ error: "unavailable" }, 503);
    }
    if (mode === "probe_html" && url === "https://portal.example.com/v1/models") {
      return new Response("<!doctype html><html><body>Login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (mode === "resp_output_arr" && url === "https://api.openai.com/v1/responses") {
      const sse =
        'event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"来自 output 数组的回复"}]}],"usage":{"input_tokens":15,"output_tokens":7}}}\n\n';
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(sse));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (mode === "plain_text_json" && url === "https://api.openai.com/v1/chat/completions") {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "纯JSON回退成功" } }],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    if (mode === "empty_sse" && url === "https://api.openai.com/v1/chat/completions") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (mode === "midstream_err" && url === "https://api.openai.com/v1/chat/completions") {
      const sse =
        'data: {"choices":[{"delta":{"content":"部分输出"}}]}\n\n' +
        'data: {"error":{"message":"rate limit hit"}}\n\n';
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(sse));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return makeJsonResponse({ error: "unexpected " + url }, 404);
  }) as typeof fetch;

  const waitUntil = async (pred: () => boolean, ms = 2000) => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > ms) throw new Error("waitUntil timeout");
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  // 1. Corrupt side-chats + stale "streaming" message in oka.release.data.v1 on cold start
  await Storage.setItem("oka.auth.mode", "byok");
  await Storage.setItem("oka.release.side-chats.v1", "{corrupt_json");
  await Storage.setItem(
    "oka.release.data.v1",
    JSON.stringify({
      chat: {
        messages: [
          { id: "u_old", role: "user", status: "complete", createdAt: 1, blocks: [{ type: "text", markdown: "上一条" }] },
          { id: "a_stale", role: "assistant", status: "streaming", createdAt: 2, replyToId: "u_old", blocks: [] },
        ],
        tasks: [],
        decisions: [],
      },
      artifacts: [],
      schedules: [],
      todos: [],
      watchers: [],
    }),
  );
  await Storage.setItem(
    "oka.byok.providers.v1",
    JSON.stringify([
      {
        id: "oai",
        name: "OpenAI",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        hasKey: true,
        enabled: true,
        models: [{ id: "gpt-4.1", label: "GPT-4.1", contextWindow: 128000 }],
      },
    ]),
  );
  await Storage.setItem("oka.byok.keys.v1", JSON.stringify({ oai: "sk-key-1" }));
  await Storage.setItem("oka.byok.routing.v1", JSON.stringify({ primary: { providerId: "oai", modelId: "gpt-4.1" } }));

  const store = new OkaStore({ releaseBuild: true });
  try {
    mode = "slow_503";
    const connectPromise = store.connect();
    await waitUntil(() => typeof releaseBootstrap === "function");
    releaseBootstrap();
    await connectPromise;
    expect(store.authScreenVisible()).toBe(false);
    expect(store.generating()).toBe(false);
    expect(store.messages().find((m) => m.id === "a_stale")?.status).toBe("stopped");
    expect(store.providers().map((p) => p.id)).toEqual(["oai"]);

    // 2. skipToByok keeps AuthGate visible until delayed probe finishes (never flashes Q4 in dev mode either)
    const devStore = new OkaStore({ releaseBuild: false });
    try {
      let releaseDevProbe!: () => void;
      const origDevFetch = globalThis.fetch;
      (globalThis as { fetch: typeof fetch }).fetch = (async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/v1/bootstrap")) {
          await new Promise<void>((r) => {
            releaseDevProbe = r;
          });
          return makeJsonResponse({ error: "down" }, 503);
        }
        return origDevFetch(input);
      }) as typeof fetch;
      devStore.authScreenVisible.set(true);
      const skipPromise = devStore.skipToByok();
      await waitUntil(() => typeof releaseDevProbe === "function");
      expect(devStore.authScreenVisible()).toBe(true);
      releaseDevProbe();
      await skipPromise;
      expect(devStore.authScreenVisible()).toBe(false);
      expect(devStore.bootstrap().isMock).toBe(false);
      expect(devStore.messages().some((m) => JSON.stringify(m).includes("Q4 核心渠道概览"))).toBe(false);
      (globalThis as { fetch: typeof fetch }).fetch = origDevFetch;
    } finally {
      devStore.dispose();
    }

    // 3. HTML 200 probe rejection
    await store.upsertProvider({
      id: "html_test",
      name: "Portal",
      api: "openai-completions",
      baseUrl: "https://portal.example.com",
      apiKey: "sk-x",
      enabled: true,
      models: [{ id: "m1", label: "m1", contextWindow: 8000 }],
    });
    mode = "probe_html";
    const htmlProbe = await store.testProvider("html_test");
    expect(htmlProbe.ok).toBe(false);
    expect(htmlProbe.message).toContain("网页");
    await store.deleteProvider("html_test");

    // 4. OpenAI Responses completed output[] fallback
    mode = "resp_output_arr";
    expect(await store.sendMessage("测试 output 数组")).toBe(true);
    await waitUntil(() => !store.generating() && store.messages().at(-1)?.status === "complete");
    expect(store.messages().at(-1)?.blocks[0]).toEqual({ type: "text", markdown: "来自 output 数组的回复" });

    // 5. Completions plain JSON with text/plain header, empty SSE, and midstream error
    await store.upsertProvider({
      id: "comp",
      name: "Comp",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-c",
      enabled: true,
      models: [{ id: "gpt-4o-mini", label: "4o-mini", contextWindow: 128000 }],
    });
    await store.updateRouting({ primary: { providerId: "comp", modelId: "gpt-4o-mini" } });

    mode = "plain_text_json";
    expect(await store.sendMessage("测试 text/plain json")).toBe(true);
    await waitUntil(() => !store.generating() && store.messages().at(-1)?.status === "complete");
    expect(store.messages().at(-1)?.blocks[0]).toEqual({ type: "text", markdown: "纯JSON回退成功" });

    mode = "empty_sse";
    expect(await store.sendMessage("测试空SSE")).toBe(true);
    await waitUntil(() => !store.generating() && store.messages().at(-1)?.status === "error");
    expect(JSON.stringify(store.messages().at(-1)?.blocks)).toContain("模型未返回任何内容");

    mode = "midstream_err";
    expect(await store.sendMessage("测试流中报错")).toBe(true);
    await waitUntil(() => !store.generating() && store.messages().at(-1)?.status === "error");
    expect(JSON.stringify(store.messages().at(-1)?.blocks)).toContain("部分输出");
    expect(JSON.stringify(store.messages().at(-1)?.blocks)).toContain("rate limit hit");
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("parseDiscoveredModels 与 discoverProviderModels 支持 OpenAI/Anthropic、回退 /models 与 HTML 拒绝", async () => {
  expect(parseDiscoveredModels({
    data: [
      { id: "gpt-4.1", context_window: 100000 },
      { id: "gpt-4.1" },
      { id: "claude-sonnet-4", display_name: "Claude Sonnet 4", context_length: 200000 },
    ],
  })).toEqual([
    { id: "gpt-4.1", label: "gpt-4.1", contextWindow: 100000, supportsVision: true },
    { id: "claude-sonnet-4", label: "Claude Sonnet 4", contextWindow: 200000, supportsVision: true },
  ]);
  expect(parseDiscoveredModels({ models: [{ name: "models/gemini-2.5-pro" }, "custom-llm"] })).toEqual([
    { id: "gemini-2.5-pro", label: "gemini-2.5-pro", contextWindow: 128000, supportsVision: true },
    { id: "custom-llm", label: "custom-llm", contextWindow: 128000, supportsVision: true },
  ]);

  const origFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  let mode: "openai" | "fallback" | "anthropic" | "html" = "openai";
  (globalThis as { fetch: typeof fetch }).fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seenUrls.push(url);
    if (mode === "openai") {
      expect(headers.get("authorization")).toBe("Bearer sk-disc-oai");
      return new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (mode === "fallback") {
      if (url.endsWith("/v1/models")) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({ data: [{ id: "relay-model-a" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (mode === "anthropic") {
      expect(headers.get("x-api-key")).toBe("sk-disc-ant");
      expect(headers.get("anthropic-version")).toBe("2023-06-01");
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-20250514", display_name: "Claude 4 Sonnet" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("<!DOCTYPE html><html><body>wrong url</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  }) as typeof fetch;

  const store = new OkaStore({ releaseBuild: true });
  try {
    await store.connect();
    await store.skipToByok();

    const oaiRes = await store.discoverProviderModels({
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-disc-oai",
    });
    expect(oaiRes.ok).toBe(true);
    expect(oaiRes.models.map((m) => m.id)).toEqual(["deepseek-chat", "deepseek-reasoner"]);

    mode = "fallback";
    seenUrls.length = 0;
    const fbRes = await store.discoverProviderModels({
      api: "openai-completions",
      baseUrl: "https://relay.example.com",
      apiKey: "sk-fb",
    });
    expect(fbRes.ok).toBe(true);
    expect(fbRes.models.map((m) => m.id)).toEqual(["relay-model-a"]);
    expect(seenUrls).toEqual(["https://relay.example.com/v1/models", "https://relay.example.com/models"]);

    mode = "anthropic";
    const antRes = await store.discoverProviderModels({
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-disc-ant",
    });
    expect(antRes.ok).toBe(true);
    expect(antRes.models[0]).toMatchObject({ id: "claude-sonnet-4-20250514", label: "Claude 4 Sonnet" });

    mode = "html";
    const htmlRes = await store.discoverProviderModels({
      api: "openai-completions",
      baseUrl: "https://example.com",
      apiKey: "sk-h",
    });
    expect(htmlRes.ok).toBe(false);
    expect(htmlRes.error).toContain("网页");

    // activeModelSummary + allSelectableModels
    await store.upsertProvider({
      id: "ds",
      name: "DeepSeek",
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-saved-key",
      enabled: true,
      models: [
        { id: "deepseek-chat", label: "DeepSeek Chat", contextWindow: 64000 },
        { id: "deepseek-reasoner", label: "DeepSeek R1", contextWindow: 64000 },
      ],
    });
    await store.updateRouting({ primary: { providerId: "ds", modelId: "deepseek-reasoner" } });
    expect(store.activeModelSummary()?.modelId).toBe("deepseek-reasoner");
    expect(store.allSelectableModels()).toEqual([
      { providerId: "ds", providerName: "DeepSeek", api: "openai-completions", modelId: "deepseek-chat", label: "DeepSeek Chat", isPrimary: false },
      { providerId: "ds", providerName: "DeepSeek", api: "openai-completions", modelId: "deepseek-reasoner", label: "DeepSeek R1", isPrimary: true },
    ]);

    // Reuse saved key via providerId
    mode = "openai";
    const reused = await store.discoverProviderModels({
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      providerId: "ds",
    });
    expect(reused.ok).toBe(false); // expects Bearer sk-disc-oai, proves stored sk-saved-key was actually sent
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});

test("detectByokVendor covers all 8 vendors and Direct-BYOK emits default high thinking + auto webSearch (respecting off overrides)", async () => {
  expect(detectByokVendor({ id: "ds", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1" }, "deepseek-chat")).toBe("deepseek");
  expect(detectByokVendor({ id: "qwen", api: "openai-completions", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" }, "qwen3-max")).toBe("qwen");
  expect(detectByokVendor({ id: "kimi", api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1" }, "kimi-k2")).toBe("kimi");
  expect(detectByokVendor({ id: "mm", api: "anthropic-messages", baseUrl: "https://api.minimax.io/anthropic" }, "MiniMax-M2")).toBe("minimax");
  expect(detectByokVendor({ id: "oai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }, "gpt-5")).toBe("openai");
  expect(detectByokVendor({ id: "ant", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }, "claude-opus-4-7")).toBe("anthropic");
  expect(detectByokVendor({ id: "grok", api: "openai-responses", baseUrl: "https://api.x.ai/v1" }, "grok-4")).toBe("grok");
  expect(detectByokVendor({ id: "meta", api: "openai-completions", baseUrl: "https://api.meta.ai/v1" }, "muse-spark")).toBe("meta");
  expect(detectByokVendor({ id: "custom", api: "openai-completions", baseUrl: "https://proxy.example.com/v1" }, "my-model")).toBe("generic");

  const origFetch = globalThis.fetch;
  const capturedBodies: Array<Record<string, unknown>> = [];
  (globalThis as { fetch: typeof fetch }).fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.includes("/chat/completions")) {
      throw new Error("offline mock");
    }
    capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    const sse = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const store = new OkaStore({ releaseBuild: true });
  try {
    await cleanClientStorage();
    await store.connect();
    await store.skipToByok();
    await store.upsertProvider({
      id: "ds",
      name: "DeepSeek",
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-unit-test",
      enabled: true,
      models: [
        { id: "deepseek-chat", label: "DeepSeek Chat", contextWindow: 128000 },
        { id: "deepseek-reasoner", label: "DeepSeek Reasoner", contextWindow: 128000 },
      ],
    });
    await store.updateRouting({ primary: { providerId: "ds", modelId: "deepseek-reasoner" } });
    // Legacy spread overriding only `primary` must update `planner` too
    await store.updateRouting({ ...(store.routing()!), primary: { providerId: "ds", modelId: "deepseek-chat" } });
    expect(store.routing()?.planner?.modelId).toBe("deepseek-chat");
    expect(store.routing()?.thinkingLevel).toBe("high");
    expect(store.routing()?.webSearch).toBe("auto");

    await store.sendMessage("hello");
    await new Promise((r) => setTimeout(r, 40));
    expect(capturedBodies[0]).toMatchObject({
      model: "deepseek-chat",
      thinking: { type: "enabled" },
      reasoning_effort: "high",
      tools: [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }],
    });

    await store.updateRouting({
      primary: { providerId: "ds", modelId: "deepseek-chat" },
      planner: { providerId: "ds", modelId: "deepseek-chat" },
      thinkingLevel: "off",
      webSearch: "off",
    });
    await store.sendMessage("hello off");
    await new Promise((r) => setTimeout(r, 40));
    expect(capturedBodies[1]).toMatchObject({
      model: "deepseek-chat",
      thinking: { type: "disabled" },
    });
    expect(capturedBodies[1].tools).toBeUndefined();
    expect(capturedBodies[1].reasoning_effort).toBeUndefined();
  } finally {
    store.dispose();
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    await cleanClientStorage();
  }
});
