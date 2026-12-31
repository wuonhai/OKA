import { expect, open, test, type AccessibilityNode } from "nsh/test";

const desktop = { network: {}, width: 1288, height: 912, reducedMotion: true };

function flattenA11y(node: AccessibilityNode | null): AccessibilityNode[] {
  if (!node) return [];
  const out: AccessibilityNode[] = [node];
  for (const child of node.children ?? []) {
    out.push(...flattenA11y(child));
  }
  return out;
}

function findNode(root: AccessibilityNode | null, role: string, label: string) {
  return flattenA11y(root).find((n) => n.role === role && n.label === label);
}

test("Settings, Companion, Search, LibraryView, and SchedulesView expose labeled Dialogs and close on Escape", async () => {
  const app = await open("./App.tsx", desktop);

  // 1. Settings modal
  await app.keyboard.press("mod+,");
  await app.waitFor("模型中心");
  expect(findNode(app.accessibility(), "dialog", "设置")).toBeTruthy();
  await app.keyboard.press("escape");
  await app.waitUntil(() => !findNode(app.accessibility(), "dialog", "设置"));

  // 2. Companion (shortcuts) modal
  await app.keyboard.press("mod+/");
  await app.waitFor("id:companion-panel");
  expect(findNode(app.accessibility(), "dialog", "键盘快捷键")).toBeTruthy();
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:companion-panel"));

  // 3. Search modal (with focused input + Escape dismissal)
  await app.keyboard.press("mod+k");
  await app.waitFor("id:search");
  expect(findNode(app.accessibility(), "dialog", "搜索")).toBeTruthy();
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search"));

  // 4. LibraryView sort scrim + create space ModalSheet
  await app.press("资源库");
  await app.press("排序");
  expect(findNode(app.accessibility(), "button", "关闭排序菜单")).toBeTruthy();
  await app.press("关闭排序菜单");
  expect(findNode(app.accessibility(), "button", "关闭排序菜单")).toBeFalsy();

  await app.press("空间");
  await app.press("创建空间");
  await app.waitFor("id:space-name");
  expect(findNode(app.accessibility(), "dialog", "创建空间")).toBeTruthy();
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:space-name"));

  // 5. SchedulesView EntryDialog
  await app.keyboard.press("mod+,");
  await app.waitFor("模型中心");
  await app.scroll("settings-nav", 320);
  await app.press("日程计划");
  await app.waitFor("新建计划");
  await app.press("新建计划");
  await app.waitFor("id:entry-title");
  expect(findNode(app.accessibility(), "dialog", "新建计划")).toBeTruthy();
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:entry-title"));
});

test("ByokModelModal stacks over Settings with Escape closing only the topmost modal and blocking while busy", async () => {
  let resolveProbe: (() => void) | undefined;
  const app = await open("./App.tsx", {
    width: 1280,
    height: 840,
    reducedMotion: true,
    network: {
      "http://127.0.0.1:7788/v1/bootstrap": { status: 503 },
      "POST https://api.openai.com/v1/responses": async () => {
        await new Promise<void>((resolve) => {
          resolveProbe = resolve;
        });
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: { id: "resp_ok", output: [] },
        };
      },
    },
  });

  // Skip to BYOK if auth screen is shown, or open Settings -> Models
  if (app.shows("跳过登录（离线 BYOK 模式）")) {
    await app.press("跳过登录（离线 BYOK 模式）");
    await app.waitFor("id:byok-modal");
    expect(findNode(app.accessibility(), "dialog", "配置 BYOK 模型")).toBeTruthy();
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:byok-modal"));
  }

  await app.keyboard.press("mod+,");
  await app.waitFor("模型中心");
  await app.press("模型中心");
  await app.waitFor("id:open-byok-modal");
  await app.press("id:open-byok-modal");
  await app.waitFor("id:byok-modal");
  expect(findNode(app.accessibility(), "dialog", "配置 BYOK 模型")).toBeTruthy();

  // Trigger a slow probe so busy() is true, then verify Escape is blocked
  await app.type("id:byok-name", "BusyTest");
  await app.type("id:byok-api-key", "sk-test-key");
  await app.press("id:byok-test-btn");
  await app.waitUntil(() => !!resolveProbe);
  await app.keyboard.press("escape");
  expect(app.shows("id:byok-modal")).toBe(true);

  // Release probe -> busy() becomes false -> Escape closes ByokModelModal but keeps Settings open
  resolveProbe!();
  await app.waitUntil(() => !app.texts().includes("处理中…"));
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:byok-modal"));
  expect(app.shows("id:open-byok-modal")).toBe(true);
  expect(findNode(app.accessibility(), "dialog", "设置")).toBeTruthy();
});

test("Non-dialog scrims expose button role and label, and desktop menu/drawer hide background panes from a11y", async () => {
  const app = await open("./App.tsx", { ...desktop, width: 860, height: 800 });

  // Desktop menu scrim
  await app.press("更多");
  expect(findNode(app.accessibility(), "button", "关闭菜单")).toBeTruthy();
  // Background composer should be hidden from accessibility tree while menu is open
  expect(flattenA11y(app.accessibility()).some((n) => n.label === "发送消息")).toBe(false);
  await app.press("关闭菜单");
  expect(findNode(app.accessibility(), "button", "关闭菜单")).toBeFalsy();

  // Desktop drawer scrim (at width 860, chatList is collapsed so drawer opens as overlay)
  await app.press("聊天列表");
  expect(findNode(app.accessibility(), "button", "关闭侧边栏")).toBeTruthy();
  await app.press("关闭侧边栏 >> nth=0");
  expect(findNode(app.accessibility(), "button", "关闭侧边栏")).toBeFalsy();

  // DynamicIsland expanded scrim
  await app.press("id:dynamic-island");
  expect(findNode(app.accessibility(), "button", "收起灵动岛")).toBeTruthy();
  await app.press("收起灵动岛");
  expect(findNode(app.accessibility(), "button", "收起灵动岛")).toBeFalsy();
});
