import { expect, open, test } from "nsh/test";
import type { AccountView } from "./protocol/types";

const BASE = "http://127.0.0.1:7788/v1";
type Routes = Exclude<NonNullable<NonNullable<Parameters<typeof open>[1]>["network"]>, "live">;

function baseSupportRoutes(overrides: Routes = {}): Routes {
  return {
    [BASE + "/chat/snapshot*"]: { body: { messages: [], tasks: [], decisions: [] } },
    [BASE + "/threads*"]: { body: { items: [] } },
    [BASE + "/artifacts"]: { body: [] },
    [BASE + "/schedules"]: { body: [] },
    [BASE + "/todos"]: { body: [] },
    [BASE + "/watchers"]: { body: [] },
    [BASE + "/memory/docs"]: { body: [] },
    [BASE + "/models/providers"]: { body: [] },
    [BASE + "/models/routing"]: { body: { primary: { providerId: "hosted", modelId: "gpt-4.1" } } },
    [BASE + "/usage/report"]: {
      body: { totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 },
    },
    [BASE + "/mcp/servers"]: { body: [] },
    [BASE + "/skills"]: { body: [] },
    [BASE + "/sandbox/policy"]: {
      body: { mode: "safe", workspaceAccess: "rw", networkAccess: "restricted", blockedDomains: [], allowShell: false },
    },
    [BASE + "/channels"]: { body: [] },
    [BASE + "/remote/status"]: { body: {} },
    [BASE + "/triage/policy"]: {
      body: { enabled: true, digestIntervalSec: 30, dedupeWindowSec: 60, quietHours: "", escalationPriority: "high" },
    },
    ...overrides,
  };
}

test("AuthGate 拦截未登录托管会话，登录成功后展示用户额度与模型锁定且隐藏账号管理", async () => {
  let authed = false;
  const app = await open("./App.tsx", {
    width: 1240,
    height: 860,
    reducedMotion: true,
    clock: {},
    network: {
      ...baseSupportRoutes({
        [BASE + "/events*"]: { status: 200, headers: { "content-type": "text/event-stream" }, body: "" },
      }),
      [BASE + "/bootstrap"]: {
        body: {
          version: "0.2.0",
          serverMode: "server",
          isMock: false,
          authMode: "account_hosted",
          modelConfigLocked: true,
          capabilities: {},
          remoteStatus: {},
          profile: { userName: "普通员工", assistantName: "oka" },
        },
      },
      ["POST " + BASE + "/auth/login"]: async (req) => {
        const body = JSON.parse(req.body ?? "{}") as { username?: string; password?: string };
        if (body.username !== "member1" || body.password !== "correct-pw") {
          return { status: 401, body: { error: "用户名或密码错误", code: "INVALID_CREDENTIALS" } };
        }
        authed = true;
        return {
          body: {
            token: "tok_member_1",
            workspaceId: "ws_m1",
            account: {
              id: "acc_m1",
              username: "member1",
              role: "user",
              enabled: true,
              workspaceId: "ws_m1",
              quota: { tokenLimit: 2000, tokenUsed: 200, tokenRemaining: 1800, unlimited: false },
              createdAt: 1,
              updatedAt: 1,
            },
          },
        };
      },
      [BASE + "/auth/me"]: () =>
        authed
          ? {
              body: {
                authenticated: true,
                accountId: "acc_m1",
                username: "member1",
                role: "user",
                workspaceId: "ws_m1",
                authMode: "account_hosted",
                modelConfigLocked: true,
                quota: { tokenLimit: 2000, tokenUsed: 200, tokenRemaining: 1800, unlimited: false },
              },
            }
          : { status: 401, body: { error: "unauthorized", code: "UNAUTHORIZED" } },
    },
  });

  await app.waitFor("登录账号");
  expect(app.texts()).toContain("跳过登录（离线 BYOK 模式）");
  expect(app.texts()).not.toContain("Q4 核心渠道概览");

  // 401 wrong credentials stay on AuthGate with clear error
  await app.type("id:auth-username", "member1");
  await app.type("id:auth-password", "wrong-pw");
  await app.press("登录账号");
  await app.waitFor("用户名或密码错误");

  // Valid login enters app with account badge + quota
  await app.clear("id:auth-password");
  await app.type("id:auth-password", "correct-pw");
  await app.press("登录账号");
  await app.waitFor("发送消息，开始新聊天");
  expect(app.texts()).toContain("member1");
  expect(app.texts()).toContain("余 2K");

  // Open Settings: user role MUST NOT see 账号管理, and 模型中心 MUST be locked with quota card
  await app.keyboard.press("mod+,");
  await app.waitFor("模型中心");
  expect(app.texts()).not.toContain("账号管理");
  await app.press("模型中心");
  await app.waitFor("模型由云端管理员统一托管，普通账号不可自行修改");
  expect(app.texts()).toContain("账号剩余额度");
  expect(app.texts()).toContain("1800");
  expect(app.shows("id:open-byok-modal")).toBe(false);
});

test("跳过登录进入 BYOK 模式，若仅有 faux 则自动弹出配置弹窗并支持测试与保存", async () => {
  let savedProviders = [
    {
      id: "faux",
      name: "本地占位模型",
      api: "faux",
      baseUrl: "",
      hasKey: false,
      enabled: true,
      models: [{ id: "faux-1", label: "Faux", contextWindow: 8000 }],
    },
  ];
  let savedRouting: { primary: { providerId: string; modelId: string } } = {
    primary: { providerId: "faux", modelId: "faux-1" },
  };
  let testedProviderId = "";
  let savedUpsertBody: Record<string, unknown> | null = null;
  let savedRoutingBody: Record<string, unknown> | null = null;

  const app = await open("./App.tsx", {
    width: 1240,
    height: 860,
    reducedMotion: true,
    clock: {},
    network: {
      ...baseSupportRoutes({
        [BASE + "/events*"]: { status: 200, headers: { "content-type": "text/event-stream" }, body: "" },
      }),
      [BASE + "/bootstrap"]: {
        body: {
          version: "0.2.0",
          serverMode: "local",
          isMock: false,
          authMode: "local_byok",
          modelConfigLocked: false,
          capabilities: {},
          remoteStatus: {},
          profile: { userName: "本地用户", assistantName: "oka" },
        },
      },
      [BASE + "/models/providers"]: () => ({ body: savedProviders }),
      [BASE + "/models/routing"]: () => ({ body: savedRouting }),
      ["POST " + BASE + "/models/providers"]: (req) => {
        const body = JSON.parse(req.body ?? "{}") as {
          id: string;
          name: string;
          api: string;
          baseUrl: string;
          models: Array<{ id: string; label: string; contextWindow: number }>;
        };
        savedUpsertBody = body as unknown as Record<string, unknown>;
        const added = {
          id: body.id,
          name: body.name,
          api: body.api,
          baseUrl: body.baseUrl,
          hasKey: true,
          enabled: true,
          models: body.models,
        };
        savedProviders = [...savedProviders.filter((p) => p.id !== added.id), added];
        return { body: added };
      },
      ["POST " + BASE + "/models/providers/*/test"]: (req) => {
        testedProviderId = req.url.split("/models/providers/")[1]?.split("/")[0] ?? "";
        return { body: { ok: true, latencyMs: 42, message: "ok" } };
      },
      ["PUT " + BASE + "/models/routing"]: (req) => {
        const body = JSON.parse(req.body ?? "{}") as { primary: { providerId: string; modelId: string } };
        savedRoutingBody = body as unknown as Record<string, unknown>;
        savedRouting = { primary: body.primary };
        return { body: savedRouting };
      },
    },
  });

  await app.waitFor("跳过登录");
  await app.press("跳过登录");
  await app.waitFor("配置 BYOK 模型");

  await app.press("Anthropic Messages");
  await app.type("id:byok-name", "Claude");
  await app.type("id:byok-api-key", "sk-ant-test-123");
  expect(app.value("id:byok-model-id")).toBe("claude-sonnet-4-20250514");
  await app.press("测试连接");
  await app.waitFor("连接成功 · 42ms");
  expect(testedProviderId).toBe("claude");

  await app.press("保存并启用");
  await app.waitFor("模型配置已保存并启用");
  expect(savedUpsertBody).toMatchObject({
    id: "claude",
    api: "anthropic-messages",
    apiKey: "sk-ant-test-123",
  });
  expect(savedRoutingBody).toMatchObject({
    primary: { providerId: "claude", modelId: "claude-sonnet-4-20250514" },
  });
});

test("Owner 与 Admin 的账号管理 RBAC 权限、创建用户、停用、改额度与改密", async () => {
  let managed: AccountView[] = [
    {
      id: "acc_owner",
      username: "boss",
      role: "owner",
      enabled: true,
      workspaceId: "ws_1",
      quota: { tokenLimit: null, tokenUsed: 50, tokenRemaining: null, unlimited: true },
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "acc_u1",
      username: "dev1",
      role: "user",
      enabled: true,
      workspaceId: "ws_u1",
      quota: { tokenLimit: 5000, tokenUsed: 100, tokenRemaining: 4900, unlimited: false },
      createdAt: 2,
      updatedAt: 2,
    },
  ];
  let actorRole: "owner" | "admin" = "owner";
  let actorId = "acc_owner";

  const app = await open("./App.tsx", {
    width: 1240,
    height: 860,
    reducedMotion: true,
    storage: { "oka.auth.token": "tok_rbac" },
    network: {
      ...baseSupportRoutes({
        [BASE + "/events*"]: { status: 200, headers: { "content-type": "text/event-stream" }, body: "" },
      }),
      [BASE + "/bootstrap"]: () => ({
        body: {
          version: "0.2.0",
          serverMode: "server",
          isMock: false,
          authMode: "account_hosted",
          accountId: actorId,
          role: actorRole,
          modelConfigLocked: false,
          capabilities: {},
          remoteStatus: {},
          profile: { userName: actorRole, assistantName: "oka" },
        },
      }),
      [BASE + "/auth/me"]: () => ({
        body: {
          authenticated: true,
          accountId: actorId,
          username: actorRole === "owner" ? "boss" : "mgr1",
          role: actorRole,
          workspaceId: "ws_1",
          authMode: "account_hosted",
          modelConfigLocked: false,
          quota: { tokenLimit: null, tokenUsed: 50, tokenRemaining: null, unlimited: true },
        },
      }),
      [BASE + "/admin/users"]: () => ({ body: managed }),
      ["POST " + BASE + "/admin/users"]: (req) => {
        const body = JSON.parse(req.body ?? "{}") as {
          username: string;
          role?: string;
          tokenLimit?: number;
          unlimited?: boolean;
        };
        const created: AccountView = {
          id: "acc_" + body.username,
          username: body.username,
          role: body.role === "admin" ? "admin" : "user",
          enabled: true,
          workspaceId: "ws_" + body.username,
          quota: {
            tokenLimit: body.unlimited ? null : (body.tokenLimit ?? 100000),
            tokenUsed: 0,
            tokenRemaining: body.unlimited ? null : (body.tokenLimit ?? 100000),
            unlimited: !!body.unlimited,
          },
          createdAt: 3,
          updatedAt: 3,
        };
        managed = [...managed, created];
        return { body: created };
      },
      ["PATCH " + BASE + "/admin/users/*"]: (req) => {
        const id = req.url.split("/admin/users/")[1];
        const body = JSON.parse(req.body ?? "{}") as { enabled?: boolean; tokenLimit?: number };
        managed = managed.map((u) =>
          u.id === id
            ? {
                ...u,
                enabled: body.enabled ?? u.enabled,
                quota:
                  body.tokenLimit !== undefined
                    ? {
                        ...u.quota,
                        tokenLimit: body.tokenLimit,
                        tokenRemaining: Math.max(0, body.tokenLimit - u.quota.tokenUsed),
                        unlimited: false,
                      }
                    : u.quota,
              }
            : u,
        );
        return { body: managed.find((u) => u.id === id) };
      },
      ["POST " + BASE + "/auth/login"]: () => {
        actorRole = "admin";
        actorId = "acc_mgr1";
        return {
          body: {
            token: "tok_admin",
            workspaceId: "ws_1",
            account: {
              id: "acc_mgr1",
              username: "mgr1",
              role: "admin",
              enabled: true,
              workspaceId: "ws_1",
              quota: { tokenLimit: 100000, tokenUsed: 0, tokenRemaining: 100000, unlimited: false },
              createdAt: 3,
              updatedAt: 3,
            },
          },
        };
      },
      ["POST " + BASE + "/auth/logout"]: () => ({ status: 204, body: "" }),
      ["POST " + BASE + "/admin/users/*/password"]: () => ({ body: { ok: true } }),
    },
  });

  await app.waitFor("boss");
  await app.keyboard.press("mod+,");
  await app.waitFor("账号管理");
  await app.press("账号管理");
  await app.waitFor("dev1");
  // Self/owner must not show delete action
  expect(app.shows("删除账号 boss")).toBe(false);
  expect(app.shows("删除账号 dev1")).toBe(true);

  // Owner can choose admin or user when creating account
  await app.press("新建账号");
  await app.type("id:admin-new-username", "mgr1");
  await app.type("id:admin-new-password", "pw_mgr1");
  expect(app.shows("id:admin-role-opt-admin")).toBe(true);
  await app.press("id:admin-role-opt-admin");
  await app.press("确认创建");
  await app.waitFor("mgr1");

  // Disable dev1 & reset password
  await app.press("id:admin-user-acc_u1 >> 禁用");
  await app.waitFor("已禁用");
  await app.press("id:admin-user-acc_u1 >> 改密");
  await app.type("id:admin-reset-pw-input", "newpw999");
  await app.press("确认重置");
  await app.waitFor("已重置 dev1 的密码");

  // Log out and sign back in as admin -> role selector MUST be locked to user
  await app.press("关闭设置");
  await app.press("退出登录");
  await app.waitFor("登录账号");
  await app.type("id:auth-username", "mgr1");
  await app.type("id:auth-password", "pw_mgr1");
  await app.press("登录账号");
  await app.waitFor("mgr1");
  await app.keyboard.press("mod+,");
  await app.waitFor("账号管理");
  await app.press("账号管理");
  await app.press("新建账号");
  expect(app.shows("id:admin-role-opt-admin")).toBe(false);
  expect(app.shows("id:admin-role-locked")).toBe(true);
});

test("在线多会话、只读本机旧存档、禁仿真剧本、SSE 实时事件、多表预览与上下文引用", async () => {
  let tokenUsed = 100;
  let createThreadCount = 0;
  let lastSendBody: { text?: string; contextRefs?: unknown[] } = {};
  let sheetIndex1Called = false;

  const app = await open("./App.tsx", {
    width: 1240,
    height: 860,
    reducedMotion: true,
    storage: {
      "oka.auth.token": "tok_ws",
      "oka.side-chats.v1": JSON.stringify([
        {
          id: "legacy_local_1",
          title: "早期本机存档",
          updatedAt: 50,
          messages: [
            {
              id: "leg_m1",
              role: "user",
              status: "complete",
              createdAt: 50,
              blocks: [{ type: "text", markdown: "早期本地历史内容" }],
            },
          ],
          tasks: [],
          decisions: [],
        },
      ]),
    },
    network: {
      ...baseSupportRoutes({
        [BASE + "/artifacts"]: {
          body: [
            {
              id: "art_sheet_1",
              kind: "sheet",
              title: "预算明细.xlsx",
              mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              taskTitle: "财务汇总",
              createdAt: 300,
              previewMode: "sheet_table",
              threadId: "main",
              messageId: "msg_live_1",
              downloadable: true,
            },
          ],
        },
      }),
      [BASE + "/bootstrap"]: {
        body: {
          version: "0.2.0",
          serverMode: "server",
          isMock: false,
          authMode: "account_hosted",
          accountId: "acc_ws",
          role: "user",
          modelConfigLocked: true,
          capabilities: {},
          remoteStatus: {},
          profile: { userName: "alice", assistantName: "oka" },
        },
      },
      [BASE + "/auth/me"]: () => ({
        body: {
          authenticated: true,
          accountId: "acc_ws",
          username: "alice",
          role: "user",
          workspaceId: "ws_1",
          authMode: "account_hosted",
          modelConfigLocked: true,
          quota: { tokenLimit: 5000, tokenUsed, tokenRemaining: 5000 - tokenUsed, unlimited: false },
        },
      }),
      [BASE + "/events*"]: () => {
        tokenUsed = 500;
        const sse =
          `id: 1\nevent: hello\ndata: ${JSON.stringify({
            type: "hello",
            payload: { server_mode: "server", is_mock: false, capabilities: {}, active_task_ids: [] },
          })}\n\n` +
          `id: 2\nevent: oka\ndata: ${JSON.stringify({
            type: "message.upsert",
            payload: {
              message: {
                id: "msg_live_1",
                role: "assistant",
                status: "complete",
                createdAt: 400,
                threadId: "main",
                blocks: [
                  { type: "text", markdown: "已汇总预算报表" },
                  { type: "artifact", artifact_id: "art_sheet_1", title: "预算明细.xlsx", kind: "sheet" },
                ],
                reactions: [],
              },
            },
          })}\n\n`;
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          parts: [{ body: sse, delay: 40 }],
          open: true,
        };
      },
      [BASE + "/artifacts/art_sheet_1/preview*"]: (req) => {
        const isSecondSheet = req.url.includes("sheetIndex=1");
        if (isSecondSheet) sheetIndex1Called = true;
        return {
          body: {
            artifactId: "art_sheet_1",
            title: "预算明细.xlsx",
            kind: "sheet",
            mode: "sheet_table",
            text: "",
            truncated: false,
            sheet: isSecondSheet
              ? {
                  sheetNames: ["总览", "明细表"],
                  sheetIndex: 1,
                  headers: ["科目", "实际金额"],
                  rows: [["云主机", "8800"]],
                  offset: 0,
                  totalRows: 1,
                  truncated: false,
                }
              : {
                  sheetNames: ["总览", "明细表"],
                  sheetIndex: 0,
                  headers: ["部门", "预算"],
                  rows: [["研发", "12000"]],
                  offset: 0,
                  totalRows: 1,
                  truncated: false,
                },
          },
        };
      },
      ["POST " + BASE + "/threads"]: () => {
        createThreadCount += 1;
        return { body: { id: "srv_thread_new", title: "云端讨论", updatedAt: 900 } };
      },
      ["POST " + BASE + "/chat/send"]: (req) => {
        lastSendBody = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
        return { body: { action: "started", messageId: "msg_user_ctx", threadId: "srv_thread_new" } };
      },
    },
  });

  // Legacy side chats appear under read-only archive and are NOT auto-uploaded
  await app.waitFor("已汇总预算报表");
  await app.waitFor("余 5K");
  expect(createThreadCount).toBe(0);
  expect(app.texts()).toContain("本机旧存档 (只读)");
  expect(app.texts()).toContain("早期本机存档");

  // Long press '+' on non-mock server must NOT expose 仿真剧本
  await app.longPress("添加附件");
  await app.waitFor("上传文件");
  expect(app.texts()).not.toContain("仿真剧本");

  // Select legacy archive -> read-only banner & disabled composer
  await app.press("早期本机存档");
  await app.waitFor("早期本地历史内容");
  expect(app.shows("id:readonly-legacy-composer")).toBe(true);

  // Switch to main and open multi-sheet preview, switch sheet tab, then discuss with contextRefs
  await app.press("主聊天");
  await app.press("预算明细.xlsx");
  await app.waitFor("部门");
  await app.press("工作表 明细表");
  await app.waitFor("实际金额");
  expect(sheetIndex1Called).toBe(true);

  await app.press("预览选项");
  await app.press("在聊天中讨论");
  await app.waitFor("id:composer-context-refs");
  expect(app.texts().join(" ")).toContain("预算明细.xlsx (明细表!R1:R1)");

  // Create online server thread and send message with contextRef
  await app.press("新建旁聊");
  await app.waitFor("云端讨论");
  expect(createThreadCount).toBe(1);

  await app.press("主聊天");
  await app.type("id:composer", "请核对云主机条目");
  await app.press("发送");
  expect(lastSendBody).toMatchObject({
    contextRefs: [{ kind: "artifact", id: "art_sheet_1", sheetName: "明细表", cellRange: "明细表!R1:R1" }],
  });
  expect(lastSendBody.text).toContain("请核对云主机条目");
});

test("ByokModelModal 对同名供应商去重 ID 且支持先测后存不覆盖旧项", async () => {
  const upsertedIds: string[] = [];
  let providers = [
    {
      id: "openai-custom",
      name: "自定义模型",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      hasKey: true,
      enabled: true,
      models: [{ id: "gpt-4.1", label: "GPT-4.1", contextWindow: 128000 }],
    },
  ];
  let routing = { primary: { providerId: "openai-custom", modelId: "gpt-4.1" } };

  const app = await open("./App.tsx", {
    width: 1120,
    height: 760,
    reducedMotion: true,
    clock: {},
    network: {
      ...baseSupportRoutes({
        [BASE + "/events*"]: { status: 200, headers: { "content-type": "text/event-stream" }, body: "" },
      }),
      [BASE + "/bootstrap"]: {
        body: {
          version: "0.2.0",
          serverMode: "local",
          isMock: false,
          authMode: "local_byok",
          modelConfigLocked: false,
          capabilities: {},
          remoteStatus: {},
          profile: { userName: "local", assistantName: "oka" },
        },
      },
      [BASE + "/models/providers"]: () => ({ body: providers }),
      [BASE + "/models/routing"]: () => ({ body: routing }),
      ["POST " + BASE + "/models/providers"]: (req) => {
        const body = JSON.parse(req.body ?? "{}") as {
          id: string;
          name: string;
          api: string;
          baseUrl: string;
          models: Array<{ id: string; label: string; contextWindow: number }>;
        };
        upsertedIds.push(body.id);
        const saved = {
          id: body.id,
          name: body.name,
          api: body.api,
          baseUrl: body.baseUrl,
          hasKey: true,
          enabled: true,
          models: body.models,
        };
        providers = [...providers.filter((p) => p.id !== saved.id), saved];
        return { body: saved };
      },
      ["POST " + BASE + "/models/providers/*/test"]: () => ({ body: { ok: true, latencyMs: 12 } }),
      ["PUT " + BASE + "/models/routing"]: (req) => {
        routing = JSON.parse(req.body ?? "{}") as typeof routing;
        return { body: routing };
      },
    },
  });

  await app.waitFor("跳过登录");
  await app.press("跳过登录");
  await app.waitFor("主聊天");
  await app.keyboard.press("mod+,");
  await app.waitFor("模型中心");
  await app.press("模型中心");
  await app.waitFor("id:open-byok-modal");
  await app.press("id:open-byok-modal");
  await app.waitFor("id:byok-modal");
  await app.type("id:byok-api-key", "sk-second-key");
  await app.press("测试连接");
  await app.waitFor("连接成功 · 12ms");
  await app.press("保存并启用");
  await app.waitFor("模型配置已保存并启用");
  expect(upsertedIds).toEqual(["openai-custom-2", "openai-custom-2"]);
  expect(providers).toHaveLength(2);
});

test("Windows 桌面端在托管登录态下载 >8 MiB 附件与生成产物均通过 download-ticket + openUrl", async () => {
  const ticketReqs: Array<{ path: string; auth: string }> = [];
  const bigSize = 12 * 1024 * 1024;
  const app = await open("./App.tsx", {
    width: 1240,
    height: 860,
    platform: "windows",
    reducedMotion: true,
    storage: { "oka.auth.token": "tok_win_secret" },
    network: {
      ...baseSupportRoutes({
        [BASE + "/events*"]: { status: 200, headers: { "content-type": "text/event-stream" }, body: "" },
        [BASE + "/chat/snapshot*"]: {
          body: {
            messages: [
              {
                id: "m_big_u",
                role: "user",
                status: "complete",
                createdAt: 100,
                threadId: "main",
                blocks: [{ type: "text", markdown: "大附件" }],
                attachments: [
                  {
                    id: "upl_big",
                    name: "large-upload.bin",
                    mime: "application/octet-stream",
                    size: bigSize,
                    url: "/v1/uploads/upl_big",
                  },
                ],
              },
              {
                id: "m_big_a",
                role: "assistant",
                status: "complete",
                createdAt: 200,
                threadId: "main",
                blocks: [
                  { type: "text", markdown: "大产物" },
                  {
                    type: "artifact",
                    artifact_id: "art_big",
                    title: "large-artifact.bin",
                    kind: "file",
                    mime: "application/octet-stream",
                    size: bigSize,
                  },
                ],
              },
            ],
            tasks: [],
            decisions: [],
          },
        },
        [BASE + "/artifacts"]: {
          body: [
            {
              id: "art_big",
              taskId: "t_big",
              taskTitle: "导出包",
              kind: "file",
              title: "large-artifact.bin",
              relPath: "large-artifact.bin",
              mime: "application/octet-stream",
              size: bigSize,
              previewMode: "download_only",
              downloadUrl: "/v1/artifacts/art_big/download",
              createdAt: 200,
              threadId: "main",
              messageId: "m_big_a",
            },
          ],
        },
      }),
      [BASE + "/bootstrap"]: {
        body: {
          version: "0.2.0",
          serverMode: "server",
          isMock: false,
          authMode: "account_hosted",
          accountId: "acc_win",
          role: "user",
          modelConfigLocked: true,
          capabilities: {},
          remoteStatus: {},
          profile: { userName: "winuser", assistantName: "oka" },
        },
      },
      [BASE + "/auth/me"]: {
        body: {
          authenticated: true,
          accountId: "acc_win",
          username: "winuser",
          role: "user",
          workspaceId: "ws_win",
          authMode: "account_hosted",
          modelConfigLocked: true,
          quota: { tokenLimit: 5000, tokenUsed: 100, tokenRemaining: 4900, unlimited: false },
        },
      },
      ["POST " + BASE + "/auth/download-ticket"]: (req) => {
        const body = JSON.parse(req.body ?? "{}") as { path: string };
        const auth = req.headers.authorization ?? req.headers.Authorization ?? "";
        ticketReqs.push({ path: body.path, auth });
        return {
          body: {
            ticket: "oka_dl1.ticket_" + body.path.replace(/[^a-z0-9]/gi, "_"),
            expiresAtMs: Date.now() + 60000,
          },
        };
      },
      [BASE + "/uploads/upl_big"]: {
        headers: { "content-type": "application/octet-stream" },
        body: "WEB_FALLBACK_UPLOAD_BYTES",
      },
      [BASE + "/artifacts/art_big/download"]: {
        headers: { "content-type": "application/octet-stream" },
        body: "WEB_FALLBACK_ARTIFACT_BYTES",
      },
    },
  });

  await app.waitFor("大产物");
  await app.press("资源库");
  await app.waitFor("large-upload.bin");

  // 1. Download > 8 MiB attachment upload
  await app.press("large-upload.bin");
  await app.waitFor("保存原件");
  await app.press("保存原件");
  await app.waitUntil(
    () =>
      app.openedUrls().length === 1 ||
      app.requests().some((r) => r.method === "GET" && r.url.endsWith("/v1/uploads/upl_big")),
  );
  expect(app.texts()).not.toContain("当前桌面端单文件另存上限 8 MB，请在网页端下载大文件");
  await app.press("关闭预览");

  // 2. Download > 8 MiB generated artifact
  await app.press("large-artifact.bin");
  await app.waitFor("保存原件");
  await app.press("保存原件");
  await app.waitUntil(
    () =>
      app.openedUrls().length === 2 ||
      app.requests().some((r) => r.method === "GET" && r.url.endsWith("/v1/artifacts/art_big/download")),
  );
  expect(app.texts()).not.toContain("当前桌面端单文件另存上限 8 MB，请在网页端下载大文件");

  if (app.openedUrls().length > 0) {
    // Windows desktop / headless target: MUST use download-ticket + openUrl, NEVER direct fetch or Bearer in URL
    expect(ticketReqs).toEqual([
      { path: "/v1/uploads/upl_big", auth: "Bearer tok_win_secret" },
      { path: "/v1/artifacts/art_big/download", auth: "Bearer tok_win_secret" },
    ]);
    const urls = app.openedUrls();
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("http://127.0.0.1:7788/v1/uploads/upl_big?ticket=oka_dl1.");
    expect(urls[1]).toContain("http://127.0.0.1:7788/v1/artifacts/art_big/download?ticket=oka_dl1.");
    for (const u of urls) {
      expect(u).not.toContain("tok_win_secret");
    }
    expect(app.requests().some((r) => r.url.endsWith("/v1/uploads/upl_big"))).toBe(false);
    expect(app.requests().some((r) => r.url.endsWith("/v1/artifacts/art_big/download"))).toBe(false);
  } else {
    // --target web keeps platform.os === "web" and downloads via authenticated fetch + Blob
    const dlUpl = app.requests().find((r) => r.method === "GET" && r.url.endsWith("/v1/uploads/upl_big"));
    const dlArt = app.requests().find((r) => r.method === "GET" && r.url.endsWith("/v1/artifacts/art_big/download"));
    expect(dlUpl?.headers.authorization ?? dlUpl?.headers.Authorization).toBe("Bearer tok_win_secret");
    expect(dlArt?.headers.authorization ?? dlArt?.headers.Authorization).toBe("Bearer tok_win_secret");
  }
});

test("ByokModelModal 编辑 deepseek 供应商时预选 openai-completions 并保留兼容协议", async () => {
  let savedPayload: { id?: string; api?: string; models?: Array<{ id: string }> } | null = null;
  let providers = [
    {
      id: "deepseek",
      name: "DeepSeek",
      api: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      hasKey: true,
      enabled: true,
      models: [{ id: "deepseek-chat", label: "DeepSeek Chat", contextWindow: 64000 }],
    },
  ];
  let routing = { primary: { providerId: "deepseek", modelId: "deepseek-chat" } };

  const app = await open("./App.tsx", {
    width: 1120,
    height: 760,
    reducedMotion: true,
    clock: {},
    network: {
      ...baseSupportRoutes({
        [BASE + "/events*"]: { status: 200, headers: { "content-type": "text/event-stream" }, body: "" },
      }),
      [BASE + "/bootstrap"]: {
        body: {
          version: "0.2.0",
          serverMode: "local",
          isMock: false,
          authMode: "local_byok",
          modelConfigLocked: false,
          capabilities: {},
          remoteStatus: {},
          profile: { userName: "local", assistantName: "oka" },
        },
      },
      [BASE + "/models/providers"]: () => ({ body: providers }),
      [BASE + "/models/routing"]: () => ({ body: routing }),
      ["POST " + BASE + "/models/providers"]: (req) => {
        const body = JSON.parse(req.body ?? "{}") as {
          id: string;
          name: string;
          api: string;
          baseUrl: string;
          models: Array<{ id: string; label: string; contextWindow: number }>;
        };
        savedPayload = body;
        const saved = { ...body, hasKey: true, enabled: true };
        providers = [...providers.filter((p) => p.id !== saved.id), saved];
        return { body: saved };
      },
      ["PUT " + BASE + "/models/routing"]: (req) => {
        routing = JSON.parse(req.body ?? "{}") as typeof routing;
        return { body: routing };
      },
    },
  });

  await app.waitFor("跳过登录");
  await app.press("跳过登录");
  await app.waitFor("主聊天");
  await app.keyboard.press("mod+,");
  await app.waitFor("模型中心");
  await app.press("模型中心");
  await app.waitFor("DeepSeek");
  await app.press("编辑");
  await app.waitFor("id:byok-modal");
  await app.type("id:byok-api-key", "sk-ds-updated");
  await app.press("保存并启用");
  await app.waitFor("模型配置已保存并启用");
  expect((savedPayload as { api?: string } | null)?.api).toBe("openai-completions");
});

test("反向代理子路径下 >8 MiB 下载ticket保留子路径前缀，无效或空 downloadUrl 不请求凭证", async () => {
  const SUB_BASE = "https://portal.example.com/oka/v1";
  const ticketReqs: Array<{ path: string; url: string }> = [];
  const bigSize = 11 * 1024 * 1024;

  const app = await open("./App.tsx", {
    width: 1120,
    height: 760,
    reducedMotion: true,
    storage: {
      "oka.serverUrl.v1": "https://portal.example.com/oka",
      "oka.auth.token": "tok_sub_secret",
    },
    network: {
      ...baseSupportRoutes({
        [SUB_BASE + "/events*"]: { status: 200, headers: { "content-type": "text/event-stream" }, body: "" },
        [SUB_BASE + "/todos"]: { body: [] },
        [SUB_BASE + "/threads"]: { body: [] },
        [SUB_BASE + "/remote/status"]: { body: {} },
        [SUB_BASE + "/usage/report"]: { body: { totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCostUsd: 0 } },
        [SUB_BASE + "/triage/policy"]: { body: { enabled: true, digestIntervalSec: 30, dedupeWindowSec: 60, quietHours: "", escalationPriority: "high" } },
        [SUB_BASE + "/sandbox/policy"]: { body: { mode: "safe", workspaceAccess: "rw", networkAccess: "restricted", blockedDomains: [], allowShell: false } },
        [SUB_BASE + "/memory/docs*"]: { body: [] },
        [SUB_BASE + "/models/providers"]: { body: [] },
        [SUB_BASE + "/models/routing"]: { body: { primary: { providerId: "hosted", modelId: "gpt-4.1" } } },
        [SUB_BASE + "/chat/snapshot*"]: {
          body: {
            messages: [
              {
                id: "m_sub_a",
                role: "assistant",
                status: "complete",
                createdAt: 200,
                threadId: "main",
                blocks: [
                  {
                    type: "artifact",
                    artifact_id: "art_sub_big",
                    title: "subpath-big.bin",
                    kind: "file",
                    mime: "application/octet-stream",
                    size: bigSize,
                  },
                  {
                    type: "artifact",
                    artifact_id: "art_sub_evil",
                    title: "evil-link.bin",
                    kind: "file",
                    mime: "application/octet-stream",
                    size: bigSize,
                  },
                ],
              },
            ],
            tasks: [],
            decisions: [],
          },
        },
        [SUB_BASE + "/artifacts"]: {
          body: [
            {
              id: "art_sub_big",
              taskId: "t_sub",
              taskTitle: "子路径导出",
              kind: "file",
              title: "subpath-big.bin",
              relPath: "subpath-big.bin",
              mime: "application/octet-stream",
              size: bigSize,
              previewMode: "download_only",
              downloadUrl: "/v1/artifacts/art_sub_big/download",
              createdAt: 200,
              threadId: "main",
              messageId: "m_sub_a",
            },
            {
              id: "art_sub_evil",
              taskId: "t_sub",
              taskTitle: "跨源拦截产物",
              kind: "file",
              title: "evil-link.bin",
              relPath: "evil-link.bin",
              mime: "application/octet-stream",
              size: bigSize,
              previewMode: "download_only",
              downloadUrl: "https://evil.example.com/v1/artifacts/art_sub_evil/download",
              createdAt: 201,
              threadId: "main",
              messageId: "m_sub_a",
            },
          ],
        },
      }),
      [SUB_BASE + "/bootstrap"]: {
        body: {
          version: "0.2.0",
          serverMode: "server",
          isMock: false,
          authMode: "account_hosted",
          accountId: "acc_sub",
          role: "user",
          modelConfigLocked: true,
          capabilities: {},
          remoteStatus: {},
          profile: { userName: "subuser", assistantName: "oka" },
        },
      },
      [SUB_BASE + "/auth/me"]: {
        body: {
          authenticated: true,
          accountId: "acc_sub",
          username: "subuser",
          role: "user",
          workspaceId: "ws_sub",
          authMode: "account_hosted",
          modelConfigLocked: true,
          quota: { tokenLimit: 5000, tokenUsed: 0, tokenRemaining: 5000, unlimited: false },
        },
      },
      ["POST " + SUB_BASE + "/auth/download-ticket"]: (req) => {
        const body = JSON.parse(req.body ?? "{}") as { path: string };
        ticketReqs.push({ path: body.path, url: req.url });
        return {
          body: {
            ticket: "oka_dl1.subpath_ok",
            expiresAtMs: Date.now() + 60000,
          },
        };
      },
      [SUB_BASE + "/artifacts/art_sub_big/download"]: {
        headers: { "content-type": "application/octet-stream" },
        body: "SUBPATH_FALLBACK",
      },
    },
  });

  await app.waitFor("资源库");
  await app.press("资源库");
  await app.waitFor("subpath-big.bin");

  // 1. Cross-origin downloadUrl must NOT call download-ticket or openUrl
  await app.press("evil-link.bin");
  await app.waitFor("保存原件");
  await app.press("保存原件");
  await app.waitUntil(() => app.texts().some((t) => t.includes("非法的下载地址") || t.includes("下载文件失败")));
  expect(ticketReqs).toHaveLength(0);
  await app.press("关闭预览");

  // 2. Valid subpath download must preserve /oka in both ticket request URL & openUrl target while sending canonical /v1/... path
  await app.press("subpath-big.bin");
  await app.waitFor("保存原件");
  await app.press("保存原件");
  await app.waitUntil(
    () =>
      app.openedUrls().length === 1 ||
      app.requests().some((r) => r.method === "GET" && r.url === SUB_BASE + "/artifacts/art_sub_big/download"),
  );

  if (app.openedUrls().length > 0) {
    expect(ticketReqs).toEqual([
      { path: "/v1/artifacts/art_sub_big/download", url: SUB_BASE + "/auth/download-ticket" },
    ]);
    expect(app.openedUrls()[0]).toBe(
      "https://portal.example.com/oka/v1/artifacts/art_sub_big/download?ticket=oka_dl1.subpath_ok",
    );
  } else {
    expect(
      app.requests().some((r) => r.method === "GET" && r.url === SUB_BASE + "/artifacts/art_sub_big/download"),
    ).toBe(true);
  }
});

test("无 oka-server 时点击跳过登录进入本机直连 BYOK 模式，无 Q4 模拟数据且可直连测试、流式对话与设置管理", async () => {
  let probeCalled = false;
  let chatStreamCalled = false;

  const app = await open("./App.tsx", {
    width: 1240,
    height: 860,
    reducedMotion: true,
    clock: {},
    network: {
      [BASE + "/bootstrap"]: { status: 503 },
      ["POST https://api.openai.com/v1/responses"]: (req) => {
        const body = JSON.parse(req.body ?? "{}") as { stream?: boolean; input?: unknown };
        if (body.stream === false) {
          probeCalled = true;
          return { body: { id: "resp_ok", status: "completed" } };
        }
        chatStreamCalled = true;
        const sse =
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"直连模型"}\n\n' +
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"回复成功！"}\n\n' +
          'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":30,"output_tokens":12}}}\n\n';
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: sse,
        };
      },
    },
  });

  await app.waitFor("登录账号");
  await app.press("跳过登录");
  await app.waitFor("配置 BYOK 模型");
  expect(app.texts()).not.toContain("Q4 核心渠道概览");
  expect(app.texts()).toContain("本机直连 BYOK 模式");

  await app.clear("id:byok-name");
  await app.type("id:byok-name", "MyOpenAI");
  await app.type("id:byok-api-key", "sk-standalone-test");
  await app.press("测试连接");
  await app.waitUntil(() => app.texts().some((t) => t.includes("连接成功")));
  expect(probeCalled).toBe(true);

  await app.press("保存并启用");
  await app.waitFor("模型配置已保存并启用");

  await app.type("id:composer", "你好，请直连测试");
  await app.press("发送");
  await app.waitFor("直连模型回复成功！");
  expect(chatStreamCalled).toBe(true);

  // Settings -> Help & Models show 本机直连 BYOK 模式, Escape closes ByokModelModal without closing Settings underneath, and edit preserves key
  await app.keyboard.press("mod+,");
  await app.waitFor("模型中心");
  await app.press("帮助与支持");
  expect(app.texts()).toContain("本机直连 BYOK 模式");
  await app.press("模型中心");
  expect(app.texts()).toContain("MyOpenAI");

  await app.press("编辑");
  await app.waitFor("id:byok-modal");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:byok-modal"));
  expect(app.shows("id:open-byok-modal")).toBe(true);

  await app.press("编辑");
  await app.waitFor("id:byok-modal");
  await app.clear("id:byok-model-id");
  await app.type("id:byok-model-id", "gpt-4o");
  await app.press("保存并启用");
  await app.waitFor("模型配置已保存并启用");
  expect(app.texts()).toContain("gpt-4o");

  expect(app.shows("删除供应商 MyOpenAI")).toBe(true);
  await app.press("删除供应商 MyOpenAI");
  await app.waitUntil(() => !app.texts().includes("MyOpenAI"));
});

test("BYOK 探索模型列表、多选保存、侧边栏快速切换与无密钥重拉取修复错填模型", async () => {
  let lastAuth = "";
  const app = await open("./App.tsx", {
    width: 1280,
    height: 840,
    reducedMotion: true,
    clock: {},
    network: {
      [BASE + "/bootstrap"]: { status: 503 },
      ["GET https://relay.example.com/v1/models"]: (req) => {
        const hdrs = req.headers ?? {};
        lastAuth = hdrs["authorization"] ?? hdrs["Authorization"] ?? "";
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: {
            data: [
              { id: "deepseek-chat" },
              { id: "deepseek-reasoner" },
              { id: "gpt-4.1" },
              { id: "gpt-4o-mini" },
              { id: "claude-sonnet-4" },
              { id: "gemini-2.5-pro" },
            ],
          },
        };
      },
    },
  });
  await app.waitFor("id:auth-gate");
  await app.press("跳过登录");
  await app.waitFor("id:byok-modal");

  await app.press("id:byok-protocol-openai-completions");
  await app.clear("id:byok-name");
  await app.type("id:byok-name", "MultiRelay");
  await app.clear("id:byok-base-url");
  await app.type("id:byok-base-url", "https://relay.example.com/v1");
  await app.type("id:byok-api-key", "sk-multi-123");
  await app.clear("id:byok-model-id");
  await app.press("id:byok-discover-btn");
  await app.waitFor("id:byok-discover-ok");
  expect(lastAuth).toBe("Bearer sk-multi-123");

  // Filter & select 2 models
  await app.type("id:byok-model-search", "deepseek");
  await app.press("选择模型 deepseek-chat");
  await app.press("选择模型 deepseek-reasoner");
  await app.press("设为主模型 deepseek-reasoner");
  await app.press("保存并启用");
  await app.waitFor("模型配置已保存并启用");

  // Sidebar account badge shows active model ID and allows 1-click switching
  expect(app.texts()).toContain("deepseek-reasoner");
  await app.press("id:sidebar-model-switcher");
  await app.waitFor("deepseek-chat");
  await app.press("deepseek-chat");
  await app.waitFor("已切换模型为 deepseek-chat");
  expect(app.texts()).toContain("deepseek-chat");

  // Reopen edit from Settings -> 模型中心 (top of Settings list) and re-discover WITHOUT re-entering API key
  await app.keyboard.press("mod+,");
  await app.waitFor("模型中心");
  await app.press("模型中心");
  await app.waitFor("快速切换当前模型");
  await app.press("编辑");
  await app.waitFor("id:byok-modal");
  lastAuth = "";
  await app.press("id:byok-discover-btn");
  await app.waitFor("id:byok-discover-ok");
  expect(lastAuth).toBe("Bearer sk-multi-123");
  await app.press("关闭模型配置");
  await app.waitUntil(() => !app.shows("id:byok-modal"));
  await app.press("切换主模型为 deepseek-reasoner");
  await app.waitFor("已切换主模型为 deepseek-reasoner");
});
