import { expect, open, test } from "nsh/test";

const desktop = { network: {}, width: 1288, height: 912 };

test("主聊天呈现报告与表格，并可完成模拟订单", async () => {
  const app = await open("./App.tsx", desktop);
  expect(app.texts()).toContain("Q4 核心渠道概览");
  expect(app.texts()).toContain("Q4 运营复盘报告.pdf");
  expect(app.texts()).toContain("👍");
  await app.longPress("添加附件");
  await app.press("仿真剧本");
  await app.press("模拟扫码下单");
  expect(app.texts()).toContain("微信扫码确认支付 · 冰美式（大杯）");
  await app.press("我已扫码完成支付");
  expect(app.texts().some((t) => t.includes("已按你的决定处理"))).toBe(true);
});

test("旁聊保留独立草稿，支持重命名、置顶、归档和恢复", async () => {
  const app = await open("./App.tsx", desktop);
  await app.type("composer", "主聊天未发送");
  await app.press("新建旁聊");
  expect(app.value("composer")).toBe("");
  await app.type("composer", "旁聊草稿");
  await app.press("主聊天");
  expect(app.value("composer")).toBe("主聊天未发送");
  await app.press("新旁聊");
  expect(app.value("composer")).toBe("旁聊草稿");
  await app.press("管理旁聊 新旁聊");
  await app.press("重命名");
  await app.clear("thread-name");
  await app.type("thread-name", "出游计划");
  await app.press("保存名称");
  await app.press("管理旁聊 出游计划");
  await app.press("置顶");
  await app.press("管理旁聊 出游计划");
  await app.press("归档");
  expect(app.texts()).not.toContain("出游计划");
  await app.press("聊天选项");
  await app.press("显示已归档的聊天");
  expect(app.texts()).toContain("出游计划");
  await app.press("出游计划");
  await app.press("管理旁聊 出游计划");
  await app.press("取消归档");
  await app.press("已归档的聊天");
  expect(app.texts()).toContain("出游计划");
  await app.press("管理旁聊 出游计划");
  await app.press("删除");
  await app.press("确认删除");
  expect(app.value("composer")).toBe("主聊天未发送");
});

test("搜索可定位旁聊消息并从结果打开文件", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("新建旁聊");
  await app.type("composer", "归纳五月的出行安排");
  await app.submit("composer");
  await app.press("主聊天");
  await app.press("搜索");
  await app.type("search", "五月");
  await app.submit("search");
  expect(app.texts().some((t) => t.includes("收到「归纳五月的出行安排」"))).toBe(true);
  await app.press("搜索");
  await app.type("search", "报告.pdf");
  await app.press("打开Q4 运营复盘报告.pdf");
  expect(app.texts()).toContain("1 / 6");
  await app.press("关闭预览");
});

test("将文档加入本机空间并在分栏中起草消息", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("资源库");
  await app.press("文档");
  await app.press("选择");
  await app.press("Q4 运营复盘报告.pdf");
  await app.press("加入空间");
  await app.type("space-name", "运营复盘");
  await app.press("创建");
  await app.press("空间");
  await app.press("运营复盘");
  expect(app.texts()).toContain("Q4 运营复盘报告.pdf");
  expect(app.texts()).not.toContain("产品评审行动清单.md");
  await app.press("文档");
  await app.press("创建文档");
  expect(app.value("composer")).toContain("我想创建一份文档");
  await app.press("关闭分栏");
  await app.press("聊天");
  expect(app.value("composer")).toContain("我想创建一份文档");
});

test("窄屏抽屉和减少动态效果模式仍能切换各入口", async () => {
  const app = await open("./App.tsx", {
    network: {},
    width: 380,
    height: 760,
    reducedMotion: true,
    colorScheme: "dark",
  });
  await app.press("聊天列表");
  await app.press("id:drawer-goals");
  expect(app.texts()).toContain("追踪");
  expect(app.texts()).not.toContain("创建目标");
  expect(app.shows("聊天列表")).toBe(false);
  await app.press("id:bottom-chat");
  expect(app.shows("label:通话")).toBe(false);
  await app.press("聊天列表");
  await app.press("收起");
  expect(app.value("composer")).toBe("");
});

test("待发附件和引用随会话保留，移除后不再出现", async () => {
  const app = await open("./App.tsx", desktop);
  await app.longPress("Q4 核心渠道概览");
  await app.press("引用");
  await app.paste("composer", { files: [new URL("./nsh.json", import.meta.url).href] });
  await app.press("新建旁聊");
  expect(app.texts()).not.toContain("nsh.json");
  await app.press("主聊天");
  expect(app.texts()).toContain("nsh.json");
  await app.press("取消引用");
  await app.press("移除 nsh.json");
  await app.press("新旁聊");
  await app.press("主聊天");
  expect(app.texts()).not.toContain("nsh.json");
});

test("资源库切换分类会清除选择，可以从空间移出文件并保留原件", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("资源库");
  await app.press("文档");
  await app.press("选择");
  await app.press("Q4 运营复盘报告.pdf");
  await app.press("图片");
  expect(app.texts()).not.toContain("加入空间");
  await app.press("空间");
  await app.press("创建空间");
  await app.type("space-name", "待整理");
  await app.press("创建");
  await app.press("待整理");
  expect(app.texts()).toContain("在文档或影音内容中选择文件，加入这个空间");
  await app.press("文档");
  await app.press("排序");
  await app.press("文件大小");
  await app.press("选择");
  await app.press("Q4 运营复盘报告.pdf");
  await app.press("加入空间");
  await app.press("待整理");
  await app.press("空间");
  await app.press("待整理");
  await app.press("选择");
  await app.press("Q4 运营复盘报告.pdf");
  await app.press("移出 (1)");
  await app.press("确定");
  expect(app.texts()).not.toContain("Q4 运营复盘报告.pdf");
  await app.press("文档");
  expect(app.texts()).toContain("Q4 运营复盘报告.pdf");
});

test("从归档视图新建旁聊后自动切回普通列表，搜索可定位选项卡", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("聊天选项");
  await app.press("显示已归档的聊天");
  await app.keyboard.press("mod+shift+o");
  expect(app.texts()).toContain("新旁聊");
  await app.type("composer", "我想喝杯咖啡");
  await app.submit("composer");
  await app.press("主聊天");
  await app.keyboard.press("mod+k");
  await app.type("search", "微信扫码确认支付");
  await app.submit("search");
  expect(app.texts()).toContain("取消订单");
});

test("搜索输入框中按 Esc 关闭面板，来回切换侧栏不会丢失草稿", async () => {
  const app = await open("./App.tsx", { ...desktop, width: 970, clock: {} });
  await app.type("composer", "五月行程草稿");
  await app.keyboard.press("mod+k");
  await app.type("search", "渠道");
  await app.keyboard.press("escape");
  expect(app.texts()).not.toContain("搜索结果");
  await app.keyboard.press("mod+b");
  await app.clock!.runFor(240);
  expect(app.texts()).not.toContain("主聊天");
  expect(app.value("composer")).toBe("五月行程草稿");
  await app.keyboard.press("mod+b");
  await app.clock!.runFor(240);
  expect(app.texts()).toContain("主聊天");
  expect(app.value("composer")).toBe("五月行程草稿");
});

test("目标页展开聊天面板，先关闭浮动列表，再关闭分栏", async () => {
  const app = await open("./App.tsx", { network: {}, width: 1288, height: 912 });
  await app.press("目标");
  await app.press("打开侧边栏");
  expect(app.texts()).toContain("追踪");
  await app.press("聊天列表");
  expect(app.texts()).toContain("主聊天");
  await app.keyboard.press("escape");
  await app.waitFor("id:mobile-drawer", { state: "gone" });
  expect(app.texts()).not.toContain("主聊天");
  await app.press("关闭分栏");
  expect(app.texts()).toContain("追踪");
  await app.press("搜索");
  await app.type("search", "运营");
  await app.press("清除搜索内容");
  expect(app.texts()).toContain("最近访问");
  await app.press("关闭搜索");
  await app.setViewport(2048, 1280);
  await app.press("打开侧边栏");
  await app.press("关闭分栏");
  await app.keyboard.press("mod+b");
  await app.press("关闭分栏");
});

test("桌面更多菜单从设置打开日程计划", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("更多");
  expect(app.texts()).not.toContain("日程计划");
  await app.press("设置");
  await app.scroll("settings-nav", 320);
  await app.press("日程计划");
  expect(app.texts()).toContain("轻待办");
});

test("搜索弹窗顶部关闭区域高度满足 24px 且在矮屏下不与搜索卡片重叠", async () => {
  const app = await open("./App.tsx", { ...desktop, height: 320, reducedMotion: true });
  await app.keyboard.press("mod+k");
  await app.waitFor("id:search");
  const dismiss = app.layout("关闭搜索")!;
  const searchInput = app.layout("id:search")!;
  expect(dismiss.height).toBe(24);
  expect(dismiss.width).toBeGreaterThanOrEqual(24);
  expect(searchInput.y).toBeGreaterThanOrEqual(dismiss.y + dismiss.height);
  await app.press("关闭搜索");
  expect(app.shows("id:search")).toBe(false);
});
