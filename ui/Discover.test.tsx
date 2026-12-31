import { expect, open, test } from "nsh/test";
import { addGoalDraft, renameGoalDraft, subGoalDraft } from "./client/goals";

const desktop = { platform: "windows" as const, network: {}, width: 1286, height: 910 };
const first = "确认 oka v0.1 NSH 视觉 Token 与四端布局";
const second = "接入外部生图 MCP 服务做测试";

test("目标页只展示分组和已保存的周期任务，滚动标题吸顶", async () => {
  const app = await open("./App.tsx", { ...desktop, height: 336, reducedMotion: true });
  await app.press("目标");
  expect(app.texts()).toContain("追踪");
  expect(app.shows("id:tracked-goals")).toBe(true);
  expect(app.texts()).toContain("工作日早间简报");
  expect(app.texts()).not.toContain("筛选事件");
  expect(app.texts()).not.toContain("轻待办");
  expect(app.texts()).not.toContain("探索");
  expect(app.texts()).not.toContain("创建目标");
  for (const name of ["健康", "人际关系", "金融", "职业", "兴趣", "效率提升", "其他"])
    expect(app.shows("label:" + name)).toBe(false);
  const top = app.layout("text:目标")!.y;
  await app.scroll("discover-scroll", 120);
  expect(app.layout("text:目标")!.y).toBeLessThan(top);
  expect(app.layout("text:目标")!.y).toBeGreaterThanOrEqual(0);
  await app.press("资源库");
  await app.press("目标");
  expect(app.layout("text:目标")!.y).toBe(top);
});

test("目标菜单切换辅助字幕，保留标题和追踪中的目标", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("目标");
  expect(app.texts().join(" ")).toMatch("08:30");
  await app.press("管理目标");
  for (const label of ["显示辅助字幕", "自动排序", "已完成的目标"])
    expect(app.texts()).toContain(label);
  expect(app.texts()).not.toContain("手动创建目标");
  expect(app.texts()).not.toContain("日程计划");
  await app.press("显示辅助字幕");
  expect(app.texts().join(" ")).not.toMatch("08:30");
  expect(app.texts()).toContain("工作日早间简报");
  await app.press("管理目标");
  await app.press("显示辅助字幕");
  expect(app.texts().join(" ")).toMatch("08:30");
});

test("逐行操作菜单和重命名，讨论只向左侧输入框添加草稿", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("目标");
  await app.hover("id:goal-row-todo_2");
  await app.press("管理目标 " + second);
  for (const name of ["讨论", "重命名", "添加子目标", "已完成", "删除"])
    expect(app.texts()).toContain(name);
  await app.press("重命名");
  await app.waitFor("id:composer");
  expect(app.value("composer")).toBe(renameGoalDraft(second));
  expect(app.shows("id:goal-title")).toBe(false);
  expect(app.texts()).toContain(second);
  await app.type("composer", "新名称");
  await app.submit("composer");
  await app.waitFor("完成 新名称");
  await app.type("composer", "保留这行");
  await app.press("管理目标 新名称");
  await app.press("讨论");
  expect(app.value("composer")).toBe("我们来聊聊我的目标“新名称”");
  await app.press("恢复原草稿");
  expect(app.value("composer")).toBe("保留这行");
  expect(app.texts()).toContain("追踪");
  await app.press("关闭分栏");
  expect(app.texts()).not.toContain("创建目标");
});

test("添加子目标保留分栏草稿，发送后缩进，完成并恢复父目标时保留子项", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("目标");
  await app.hover("id:goal-row-todo_1");
  await app.press("管理目标 " + first);
  await app.press("添加子目标");
  await app.waitFor("id:composer");
  expect(app.value("composer")).toBe(subGoalDraft(first));
  await app.type("composer", "核对输入框间距");
  await app.press("关闭分栏");
  await app.waitFor("id:composer", { state: "gone" });
  expect(app.shows("讨论 核对输入框间距")).toBe(false);
  await app.press("打开侧边栏");
  expect(app.value("composer")).toBe(subGoalDraft(first) + "核对输入框间距");
  await app.submit("composer");
  await app.waitFor("已添加子目标");
  expect(app.layout("text:核对输入框间距")!.x).toBeGreaterThan(app.layout("text:" + first)!.x);
  await app.press("关闭分栏");
  await app.press("完成 " + first);
  expect(app.shows("id:goal-checked")).toBe(true);
  await app.waitFor("id:goal-checked", { state: "gone" });
  await app.waitFor("讨论 核对输入框间距");
  expect(app.texts()).not.toContain(first);
  await app.press("管理目标");
  await app.press("已完成的目标");
  expect(app.shows("id:completed-goals")).toBe(true);
  expect(app.shows("管理已完成目标 " + first)).toBe(true);
  await app.press("重新追踪 " + first);
  await app.waitFor("重新追踪 " + first, { state: "gone" });
  await app.press("关闭已完成的目标");
  await app.waitFor("完成 " + first);
  expect(app.layout("text:核对输入框间距")!.x).toBeGreaterThan(app.layout("text:" + first)!.x);
});

test("聊天中直接描述目标，发送后创建并可通过目标菜单删除", async () => {
  const app = await open("./App.tsx", desktop);
  await app.type("composer", "帮我加个目标：每周跑步两次");
  await app.submit("composer");
  await app.waitFor("已创建目标");
  await app.press("目标");
  await app.waitFor("id:personal-goals");
  expect(app.shows("完成 每周跑步两次")).toBe(true);
  await app.hover("讨论 每周跑步两次");
  await app.press("管理目标 每周跑步两次");
  await app.press("删除");
  await app.press("确认删除");
  await app.waitFor("完成 每周跑步两次", { state: "gone" });
  expect(app.texts()).not.toContain("每周跑步两次");
});

test("手机目标页保留顶部菜单和追踪加号，加号只预填聊天，补充内容发送后才添加", async () => {
  const app = await open("./App.tsx", { ...desktop, width: 360, height: 744, reducedMotion: true });
  await app.press("目标");
  await app.press("管理目标");
  await app.press("自动排序");
  await app.press("添加目标");
  await app.waitFor("id:composer");
  expect(app.value("composer")).toBe(addGoalDraft);
  await app.type("composer", "每天散步半小时");
  expect(app.value("composer")).toBe(addGoalDraft + "每天散步半小时");
  await app.press("目标");
  expect(app.shows("id:personal-goals")).toBe(false);
  await app.press("聊天");
  await app.submit("composer");
  await app.waitFor("已创建目标");
  await app.press("目标");
  await app.waitFor("完成 每天散步半小时");
});

test("窄屏空输入框可模拟语音，草稿保留在聊天中", async () => {
  const app = await open("./App.tsx", { ...desktop, width: 360, height: 744, reducedMotion: true });
  await app.press("语音输入预览");
  await app.press("插入「每天散步半小时」");
  expect(app.value("composer")).toBe("每天散步半小时");
  expect(app.shows("语音输入预览")).toBe(false);
  await app.press("目标");
  expect(app.shows("完成 每天散步半小时")).toBe(false);
  await app.press("聊天");
  expect(app.value("composer")).toBe("每天散步半小时");
});

test("重命名定时目标后保留原日程", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("目标");
  await app.hover("id:goal-row-sch_morning");
  await app.press("管理目标 工作日早间简报");
  await app.press("重命名");
  await app.waitFor("id:composer");
  expect(app.value("composer")).toBe(renameGoalDraft("工作日早间简报"));
  await app.type("composer", "我的早报");
  await app.submit("composer");
  await app.waitFor("完成 我的早报");
  expect(app.shows("完成 工作日早间简报")).toBe(false);
  expect(app.texts().join(" ")).toMatch("08:30");
});

test("窄屏深色下讨论返回聊天，主动保存的每日目标出现在追踪中", async () => {
  const app = await open("./App.tsx", { ...desktop, width: 380, height: 760, colorScheme: "dark" });
  await app.press("目标");
  await app.press("管理目标 " + first);
  await app.press("讨论");
  expect(app.value("composer")).toBe("我们来聊聊我的目标“" + first + "”");
  await app.clear("composer");
  await app.type("composer", "每天早上8点提醒我喝水");
  await app.submit("composer");
  await app.press("目标");
  expect(app.texts()).toContain("提醒我喝水");
  expect(app.texts()).toContain("每天 08:00");
});
