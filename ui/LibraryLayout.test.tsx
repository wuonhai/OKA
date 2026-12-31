import { expect, open, test } from "nsh/test";

const report = "Q4 运营复盘报告.pdf";
const sheet = "Q4 渠道成本与转化明细.xlsx";
const desktop = { width: 1086, height: 888, network: {}, reducedMotion: true };

test("文档在 1086 点窗口为双列，最近预览不重复出现在所有文档", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("资源库");
  await app.press("文档");
  const first = app.layout(report)!;
  const second = app.layout(sheet)!;
  expect(first.x).toBeGreaterThan(381);
  expect(first.x).toBeLessThan(387);
  expect(first.y).toBeGreaterThan(146);
  expect(first.y).toBeLessThan(152);
  expect(second.x - first.x - first.width).toBeGreaterThan(18);
  expect(first.y).toBe(second.y);
  await app.press(report);
  await app.waitFor("下一页");
  await app.press("关闭预览");
  expect(app.texts()).toContain("最近");
  expect(app.texts()).toContain("所有文档");
  expect(app.texts().filter(s => s === report).length).toBe(1);
  await app.press("选择");
  expect(app.texts()).not.toContain("最近");
  expect(app.layout(report)!.y).toBe(app.layout(sheet)!.y);
});

test("手机横竖屏、中窗与宽屏切换时文档不超出面板", async () => {
  const app = await open("./App.tsx", { ...desktop, width: 320, height: 568 });
  await app.press("id:bottom-library");
  for (const [width, height] of [[320, 568], [568, 320], [812, 375], [720, 540], [960, 650], [1728, 980], [366, 732]]) {
    await app.setViewport(width, height);
    await app.waitFor("id:library-home");
    const area = app.layout("id:library-home")!;
    const card = app.layout(report)!;
    expect(card.x).toBeGreaterThanOrEqual(area.x);
    expect(card.x + card.width).toBeLessThanOrEqual(width);
    expect(card.y).toBeLessThan(height - 64);
    const compact = width < 720 || (height <= 500 && width < 960);
    expect(app.shows("id:library-tabs")).toBe(compact);
    expect(app.shows("id:bottom-nav")).toBe(compact);
    if (height <= 500 && compact) expect(app.layout("id:library-tabs")).toMatchObject({ y: 76, height: 44 });
  }
});

test("980 点分栏中的标题、筛选、文档都在右侧 500 点内", async () => {
  const app = await open("./App.tsx", { ...desktop, width: 980, height: 630 });
  await app.press("资源库");
  await app.press("文档");
  await app.press("创建文档");
  const area = app.layout("id:library-home")!;
  expect(area.x).toBeGreaterThanOrEqual(479);
  expect(area.width).toBeLessThanOrEqual(502);
  for (const name of ["创建文档", "选择", "排序", "模型生成", "我上传的", "id:library-search", "id:library-home >> " + report]) {
    const element = app.layout(name)!;
    expect(element.x).toBeGreaterThanOrEqual(area.x);
    expect(element.x + element.width).toBeLessThanOrEqual(area.x + area.width);
  }
});

test("影音内容使用方形缩略图，更多菜单可跳回上传消息", async () => {
  const app = await open("./App.tsx", { ...desktop, width: 366, height: 732 });
  const data = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="), c => c.charCodeAt(0));
  app.onPick(() => ["图一.png", "图二.png"].map(name => ({ name, type: "image/png", data })));
  await app.press("添加附件");
  await app.press("文件");
  await app.waitFor("移除 图二.png");
  await app.type("composer", "留存两张图");
  await app.press("发送");
  await app.press("id:bottom-library");
  await app.press("id:library-media");
  await app.waitFor("图一.png");
  const first = app.layout("图一.png")!;
  const second = app.layout("图二.png")!;
  expect(first.width).toBe(first.height);
  expect(first.y).toBe(second.y);
  expect(first.width).toBeGreaterThan(105);
  await app.press("资料选项 图一.png");
  await app.press("查看原消息");
  await app.waitFor("预览附件 图一.png");
  expect(app.texts()).toContain("留存两张图");
});
