import { expect, open, test } from "nsh/test";

const phone = { width: 375, height: 812, network: {}, reducedMotion: true };
const report = "Q4 运营复盘报告.pdf";
const md = "每周工作笔记与和团队讨论后的周五计划.md";

test("资源库跳回很早的附件时，手机列表完成测量后仍能看到目标气泡", async () => {
  const base = "http://127.0.0.1:3090/v1";
  const messages = Array.from({ length: 34 }, (_, i) => ({
    id: "row_" + i, role: i % 2 ? "assistant" : "user", status: "complete", createdAt: 100 + i,
    blocks: [{ type: "text", markdown: "第 " + i + " 条模拟记录。" + "长短交替。".repeat(i % 6) }],
    attachments: i === 4 ? [{ id:"upl_4", name:"历史记录.txt", mime:"text/plain", size:4, url:"/v1/uploads/upl_4" }] : [],
  }));
  const app = await open("./App.tsx", { ...phone, network: {
    [base + "/bootstrap"]: { body: { profile: { userName:"你", assistantName:"oka" }, isMock:true } },
    [base + "/chat/snapshot"]: { body: { messages, tasks:[], decisions:[] } },
    [base + "/uploads/upl_4"]: { body:"test" },
  }});
  await app.waitUntil(() => app.texts().some(t => t.includes("第 33 条模拟记录")));
  await app.press("id:bottom-library");
  await app.press("历史记录.txt");
  await app.waitFor("查看原消息");
  await app.press("查看原消息");
  await app.waitFor("回到最新消息");
  await app.wait(350);
  const chip = app.layout("预览附件 历史记录.txt")!;
  expect(chip.y).toBeGreaterThanOrEqual(100);
  expect(chip.y + chip.height).toBeLessThanOrEqual(app.layout("id:composer-shell")!.y);
});

test("手机只在聊天页常驻会话入口，资源库通过底栏长按及头像设置可达", async () => {
  const app = await open("./App.tsx", phone);
  expect(app.shows("聊天列表")).toBe(true);
  await app.press("id:bottom-library");
  expect(app.shows("聊天列表")).toBe(false);
  await app.longPress("id:bottom-chat");
  await app.waitFor("新建旁聊");
  await app.press("收起");
  await app.press("id:dynamic-island");
  await app.waitFor("收起详情");
  await app.press("助手资料");
  await app.press("设置");
  await app.press("关闭设置");
  expect(app.shows("id:library-home")).toBe(true);
});

test("长文件名的预览跨手机横竖屏与桌面，原文及来源均可访问", async () => {
  const app = await open("./App.tsx", phone);
  const body = "# 本周回顾\n\n保留原始内容。";
  app.onPick(() => [{name:md,type:"text/markdown",data:new TextEncoder().encode(body)}]);
  await app.press("添加附件");
  await app.press("文件");
  await app.waitFor("移除 " + md);
  expect(app.layout("id:draft-attachments")!.height).toBe(88);
  await app.type("composer","资料归档测试");
  await app.press("发送");
  await app.waitFor("预览附件 " + md);
  await app.press("id:bottom-library");
  await app.press(md);
  await app.waitFor("预览选项");
  for (const [width,height] of [[320,568],[812,375],[720,810],[960,680],[1440,900]]) {
    await app.setViewport(width,height);
    const close=app.layout("关闭预览")!;
    expect(close.x).toBeGreaterThanOrEqual(0);
    expect(close.x + close.width).toBeLessThanOrEqual(width);
    expect(app.layout("id:file-viewer")!.width).toBe(width < 720 || height === 375 ? width : width - 80);
  }
  await app.press("预览选项");
  await app.press("查看源代码");
  await app.waitFor("id:uploaded-text");
  expect(app.texts()).toContain(body);
  await app.press("查看原消息");
  expect(app.shows("id:file-viewer")).toBe(false);
  await app.waitFor("预览附件 " + md);
});

test("文档预览并排聊天保留页码与草稿，可直接返回原消息", async () => {
  const app = await open("./App.tsx",{...phone,width:1086,height:888});
  await app.type("composer","先保留这个草稿");
  await app.press("资源库");
  await app.press(report);
  await app.waitFor("下一页");
  await app.press("下一页");
  await app.press("展开预览聊天");
  expect(app.layout("id:file-viewer")!.x).toBe(480);
  expect(app.value("composer")).toBe("先保留这个草稿");
  expect(app.texts()).toContain("2 / 6");
  await app.press("收起预览聊天");
  expect(app.texts()).toContain("2 / 6");
  await app.press("查看原消息");
  await app.waitFor("Q4 核心渠道概览");
  expect(app.value("composer")).toBe("先保留这个草稿");
});

test("图片预览可切换同一资源库内的图片，关闭后保持影音分类", async () => {
  const app=await open("./App.tsx",phone);
  const data=Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="), c=>c.charCodeAt(0));
  app.onPick(()=>["草图.png","定稿.png"].map(name=>({name,type:"image/png",data})));
  await app.press("添加附件");
  await app.press("文件");
  await app.waitFor("移除 草图.png");
  await app.press("发送");
  await app.waitFor("预览附件 草图.png");
  await app.press("id:bottom-library");
  await app.press("id:library-media");
  await app.press("草图.png");
  await app.waitFor("id:library-image");
  await app.press("预览 定稿.png");
  await app.waitUntil(()=>app.accessibility("预览 定稿.png")?.selected===true);
  await app.press("关闭预览");
  expect(app.shows("定稿.png")).toBe(true);
});
