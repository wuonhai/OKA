import { expect, open, test } from "nsh/test";

const desktop = { network: {}, width: 1288, height: 912 };

test("聊天面板直接检索消息与决策，回车打开匹配会话", async () => {
  const app = await open("./App.tsx", desktop);
  await app.type("composer", "主聊天草稿");
  await app.press("搜索聊天");
  expect(app.texts()).not.toContain("最近访问");
  await app.type("thread-search", "交付你更偏好");
  expect(app.texts()).toContain("这次交付你更偏好哪种呈现形式？");
  await app.submit("thread-search");
  expect(app.value("thread-search")).toBe("");
  expect(app.value("composer")).toBe("");
  await app.type("thread-search", "q4 核心渠道概览");
  await app.press("定位消息 Q4 核心渠道概览");
  expect(app.value("composer")).toBe("主聊天草稿");
});

test("搜索支持清除和 Esc，Ctrl+K 仍能打开全局搜索", async () => {
  const app = await open("./App.tsx", { ...desktop, platform: "web", colorScheme: "dark" });
  await app.type("thread-search", "不存在的聊天");
  expect(app.texts()).toContain("没有找到匹配的聊天");
  await app.press("清除聊天搜索");
  expect(app.value("thread-search")).toBe("");
  await app.type("thread-search", "主聊天");
  await app.keyboard.press("escape");
  expect(app.value("thread-search")).toBe("");
  await app.type("thread-search", "旁聊");
  await app.keyboard.press("mod+k");
  expect(app.texts()).toContain("最近访问");
  await app.press("关闭搜索");
  expect(app.value("thread-search")).toBe("旁聊");
});

test("普通列表和归档列表只检索各自的聊天", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("管理旁聊 给我一些选项框看看");
  await app.press("归档");
  await app.type("thread-search", "选项框");
  expect(app.texts()).toContain("没有找到匹配的聊天");
  await app.press("聊天选项");
  await app.press("显示已归档的聊天");
  await app.press("打开聊天 给我一些选项框看看");
  expect(app.texts()).toContain("已归档的聊天");
  await app.type("thread-search", "主聊天");
  expect(app.texts()).toContain("没有找到匹配的聊天");
});

test("侧栏四个入口显示悬停提示，移动和切换不会泄漏旧提示", async () => {
  const app = await open("./App.tsx", { ...desktop, platform: "windows", clock: {} });
  for (const name of ["聊天", "搜索", "目标", "资源库"]) {
    expect(app.shows("label:" + name)).toBe(true);
  }
  for (const name of ["通话", "邀请", "点子", "事件", "在聊天中创建空间", "在其他设备上使用"]) {
    expect(app.shows("label:" + name)).toBe(false);
  }
  await app.hover("id:rail-search");
  await app.wait(160);
  expect(app.texts()).toContain("Ctrl+K");
  await app.hover("id:rail-chat");
  await app.wait(160);
  expect(app.texts()).toContain("Ctrl+J");
  expect(app.texts()).not.toContain("Ctrl+K");
  await app.hover("id:rail-goal");
  await app.wait(180);
  expect(app.texts()).toContain("目标");
  await app.hover("id:rail-library");
  await app.wait(180);
  expect(app.texts()).not.toContain("目标");
  expect(app.texts()).toContain("资源库");
  await app.hover("id:composer");
  await app.wait(200);
  expect(app.texts()).not.toContain("资源库");
  await app.press("目标");
  await app.keyboard.press("mod+j");
  expect(app.value("composer")).toBe("");
});
