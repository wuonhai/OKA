import { expect, open, test } from "nsh/test";
import { addGoalDraft } from "./client/goals";

const phone = { width: 366, height: 732, network: {}, colorScheme: "dark" as const, reducedMotion: true };

test("窄屏用四个等宽底栏入口托起输入框，切页不丢草稿", async () => {
  const app = await open("./App.tsx", phone);
  const bar = app.layout("id:bottom-nav")!;
  const input = app.layout("id:composer-shell")!;
  expect(bar.y + bar.height).toBe(732);
  expect(bar.height).toBe(64);
  expect(input).toMatchObject({ x: 16, width: 334, height: 48 });
  expect(input.y + input.height).toBe(bar.y);
  expect(app.layout("id:rail-chat")).toBe(null);
  let previous = 0;
  for (const id of ["chat","search","goals","library"]) {
    const tab = app.layout("id:bottom-" + id)!;
    expect(tab.x).toBeGreaterThan(previous);
    expect(tab.y).toBe(bar.y + 16);
    previous = tab.x;
  }
  await app.type("composer", "保留");
  await app.press("id:bottom-search");
  await app.waitFor("id:search");
  await app.press("关闭搜索");
  await app.press("id:bottom-library");
  await app.waitFor("id:library-home");
  await app.waitFor("Q4 运营复盘报告.pdf");
  await app.waitFor("Q4 渠道成本与转化明细.xlsx");
  await app.press("id:bottom-goals");
  expect(app.texts()).toContain("追踪");
  expect(app.texts()).not.toContain("探索");
  expect(app.texts()).not.toContain("创建目标");
  await app.press("添加目标");
  expect(app.value("composer")).toBe(addGoalDraft);
  await app.press("恢复原草稿");
  expect(app.value("composer")).toBe("保留");
});

test("聊天随主窗口和分栏宽度切换布局，底栏不能占据右侧目标面板", async () => {
  const app = await open("./App.tsx", { ...phone, width: 1288, height: 912 });
  expect(app.shows("id:rail-goal")).toBe(true);
  await app.type("composer", "周五见");
  await app.press("id:rail-goal");
  await app.press("打开侧边栏");
  expect(app.shows("id:rail-chat")).toBe(false);
  const bar = app.layout("id:bottom-nav")!;
  expect(bar.x).toBe(0);
  expect(bar.width).toBeLessThan(481);
  expect(app.layout("关闭分栏")!.x).toBeGreaterThan(bar.width);
  expect(app.value("composer")).toBe("周五见");
  await app.press("聊天列表");
  await app.press("收起");
  await app.press("关闭分栏");
  await app.press("id:rail-chat");
  await app.setViewport(390, 844);
  expect(app.layout("id:bottom-nav")).toMatchObject({ x: 0, width: 390, height: 64 });
  await app.setViewport(1288, 912);
  expect(app.value("composer")).toBe("周五见");
  expect(app.shows("id:bottom-nav")).toBe(false);
  expect(app.layout("id:composer-shell")!.height).toBe(58);
});

test("抽屉可切换旁聊、打开设置，点击资料预填不带入旧附件", async () => {
  const app = await open("./App.tsx", phone);
  await app.press("聊天列表");
  expect(Math.abs(app.layout("id:mobile-drawer")!.width - 285)).toBeLessThan(0.5);
  await app.press("新建旁聊");
  await app.type("composer", "留在旁聊");
  await app.press("聊天列表");
  await app.press("主聊天");
  expect(app.value("composer")).toBe("");
  await app.press("聊天列表");
  await app.press("设置");
  await app.press("关闭设置");
  app.onPick(() => [{name:"旧草稿.txt",type:"text/plain",data:new Uint8Array([104,105])}]);
  await app.press("添加附件");
  await app.press("文件");
  await app.waitFor("移除 旧草稿.txt");
  await app.type("composer","上次的附件");
  await app.press("id:dynamic-island");
  await app.waitFor("收起详情");
  await app.press("助手资料");
  await app.press("编辑助手名称");
  await app.press("编辑名称");
  expect(app.shows("移除 旧草稿.txt")).toBe(false);
  await app.type("composer", "小墨");
  await app.submit("composer");
  await app.waitFor("移除 旧草稿.txt");
  await app.press("id:dynamic-island");
  await app.waitFor("收起详情");
  expect(app.texts()).toContain("小墨");
  expect(app.value("composer")).toBe("上次的附件");
  expect(app.requests().some((r) => r.method === "POST")).toBe(false);
});


test("目标追问时保留旧草稿，恢复后发送不会误建目标", async () => {
  const app = await open("./App.tsx", phone);
  await app.type("composer","橙子");
  await app.press("id:bottom-goals");
  await app.press("添加目标");
  await app.submit("composer");
  expect(app.value("composer")).toBe("");
  await app.press("恢复原草稿");
  expect(app.value("composer")).toBe("橙子");
  await app.submit("composer");
  await app.press("id:bottom-goals");
  expect(app.shows("完成 橙子")).toBe(false);
});
