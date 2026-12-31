import { expect, open, test } from "nsh/test";

const phone = { width: 366, height: 732, colorScheme: "dark" as const, network: {}, reducedMotion: true };
const desktop = { width: 1288, height: 912, network: {}, reducedMotion: true };
const report = "Q4 运营复盘报告.pdf";
const sheet = "Q4 渠道成本与转化明细.xlsx";

test("资源库紧凑布局直接列出聊天文件，切换影音并能定位原消息", async () => {
  const app = await open("./App.tsx", phone);
  await app.press("id:bottom-library");
  await app.waitFor("id:library-home");
  expect(app.layout("id:library-tabs")).toMatchObject({ x: 16, y: 144, height: 56, width: 334 });
  expect(app.layout("资源库选项")).toMatchObject({ x: 302, y: 12, width: 48, height: 48 });
  expect(app.layout(report)).toMatchObject({ y: 210, height: 64 });
  expect(app.layout(sheet)).toMatchObject({ y: 274, height: 64 });
  expect(app.shows("id:library-search")).toBe(false);
  await app.press("id:library-media");
  expect(app.texts()).not.toContain(report);
  expect(app.texts()).not.toContain("architecture-cover.png");
  await app.press("id:library-files");
  await app.press("资源库选项");
  await app.press("我上传的");
  expect(app.texts()).not.toContain(report);
  await app.press("我上传的");
  await app.press("资料选项 " + report);
  await app.press("查看原消息");
  expect(app.shows("id:library-home")).toBe(false);
  expect(app.texts()).toContain("Q4 核心渠道概览");
});

test("桌面资源库按原消息和来源筛选，预览聊天生成的文档与表格", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("资源库");
  expect(app.texts()).toContain(report);
  expect(app.texts()).toContain(sheet);
  expect(app.texts()).not.toContain("产品评审行动清单.md");
  await app.press("模型生成");
  await app.type("library-search", "明细");
  expect(app.texts()).not.toContain(report);
  await app.press(sheet);
  await app.waitFor("复制 TSV");
  await app.press("关闭预览");
  await app.press("清空搜索");
  await app.press(report);
  await app.waitFor("下一页");
  await app.press("下一页");
  expect(app.texts()).toContain("2 / 6");
  await app.press("关闭预览");
  await app.press("我上传的");
  expect(app.texts()).not.toContain(sheet);
  await app.press("全部");
  await app.press("查看原消息 " + sheet);
  expect(app.texts()).toContain("Q4 核心渠道概览");
});

test("旁聊上传只在发送成功后进入资源库，预览文本保留原文并可回到对应聊天", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("新建旁聊");
  const body = "**原文** <b>hello</b>";
  app.onPick(() => [{name: "资料.txt", type: "text/plain", data: new TextEncoder().encode(body)}]);
  await app.press("添加附件");
  await app.waitFor("移除 资料.txt");
  await app.press("资源库");
  expect(app.texts()).not.toContain("资料.txt");
  await app.press("聊天");
  await app.type("composer", "资料备份");
  await app.press("发送");
  await app.press("主聊天");
  await app.press("资源库");
  await app.press("我上传的");
  expect(app.texts()).not.toContain(report);
  await app.press("资料.txt");
  await app.waitFor("id:uploaded-text");
  expect(app.texts()).toContain(body);
  await app.press("关闭预览");
  await app.press("查看原消息 资料.txt");
  expect(app.texts()).toContain("资料备份");
});

test("窄屏上传图片出现在影音内容中，搜索与图片预览可用", async () => {
  const app = await open("./App.tsx", phone);
  const data = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="), c => c.charCodeAt(0));
  app.onPick(() => [{name: "photo.png", type: "image/png", data}]);
  await app.press("添加附件");
  await app.press("文件");
  await app.waitFor("移除 photo.png");
  await app.type("composer", "留存图片");
  await app.press("发送");
  await app.press("id:bottom-library");
  expect(app.texts()).not.toContain("photo.png");
  await app.press("id:library-media");
  await app.press("资源库选项");
  await app.press("搜索资料");
  await app.type("library-search", "hello");
  expect(app.texts()).not.toContain("photo.png");
  await app.press("清空搜索");
  await app.press("photo.png");
  await app.waitFor("id:library-image");
  await app.press("关闭预览");
  expect(app.shows("id:library-media")).toBe(true);
  await app.setViewport(1100, 820);
  await app.waitFor("id:library-home");
  await app.setViewport(366, 732);
  await app.waitFor("id:library-tabs");
  expect(app.texts()).not.toContain(report);
  expect(app.shows("photo.png")).toBe(true);
});

test("分栏的资源库可打开文件，缩窄后保留来源、搜索和聊天草稿", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("资源库");
  await app.press("文档");
  await app.press("创建文档");
  const draft = app.value("composer");
  const nav = app.layout("id:bottom-nav")!;
  expect(app.layout("id:library-home")!.x).toBeGreaterThanOrEqual(nav.width);
  expect(app.shows("id:library-tabs")).toBe(false);
  await app.press("id:library-home >> " + report);
  await app.waitFor("下一页");
  await app.press("关闭预览");
  await app.press("模型生成");
  await app.type("library-search", "PDF");
  await app.setViewport(366, 732);
  await app.waitFor("id:library-tabs");
  expect(app.value("library-search")).toBe("PDF");
  expect(app.texts()).toContain("模型生成");
  expect(app.texts()).toContain(report);
  expect(app.texts()).not.toContain(sheet);
  await app.press("id:bottom-chat");
  expect(app.value("composer")).toBe(draft);
});

test("不支持在线预览的上传件保留原文件名和类型，不冒充示例文档", async () => {
  const app = await open("./App.tsx", desktop);
  app.onPick(() => [{ name: "会议记录.pdf", type: "application/pdf", data: new TextEncoder().encode("%PDF-1.4") }]);
  await app.press("添加附件");
  await app.waitFor("移除 会议记录.pdf");
  await app.type("composer", "会议资料留存");
  await app.press("发送");
  await app.press("资源库");
  await app.press("我上传的");
  await app.press("会议记录.pdf");
  await app.waitFor("关闭预览");
  expect(app.texts()).toContain("仅显示文件信息");
  expect(app.texts()).toContain("PDF · application/pdf");
  expect(app.shows("id:preview-page")).toBe(false);
  expect(app.shows("下一页")).toBe(false);
});

test("窄屏从资料库回到长对话中较早的上传消息", async () => {
  const messages = Array.from({ length: 80 }, (_, i) => ({
    id: "entry-" + i, createdAt: 100000 + i, role: "user", status: "complete",
    blocks: [{ type: "text", markdown: "历史消息 " + i }],
    attachments: i === 8 ? [{ id: "notes", name: "早期记录.txt", size: 12, mime: "text/plain" }] : [],
  }));
  const app = await open("./App.tsx", { ...phone, storage: {
    "oka.offline.v1": JSON.stringify({ chat: { messages, tasks: [], decisions: [] } }),
  } });
  await app.waitFor("历史消息 79");
  await app.press("id:bottom-library");
  await app.press("资料选项 早期记录.txt");
  await app.press("查看原消息");
  await app.waitFor("预览附件 早期记录.txt", { timeout: 2500 });
  const item = app.layout("预览附件 早期记录.txt")!;
  expect(item.y).toBeGreaterThan(110);
  expect(item.y + item.height).toBeLessThan(620);
  await app.press("预览附件 早期记录.txt");
  await app.waitFor("关闭预览");
  expect(app.texts()).toContain("仅显示文件信息");
});
