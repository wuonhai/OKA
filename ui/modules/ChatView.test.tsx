import { expect, open, test } from "nsh/test";

test("输入框随多行文本增高，提交后还原，本地旁聊能按要求只回复 OK", async () => {
  const app = await open("../App.tsx", { width: 1288, height: 942, network: {}, clock: {} });
  await app.press("新建旁聊");
  const height = () => app.layout("id:composer-shell")!.height;
  const initial = height();
  expect(initial).toBe(58);
  const shell = app.layout("id:composer-shell")!;
  const plus = app.layout("添加附件")!;
  expect(plus.x + plus.width / 2 - shell.x).toBe(28);
  expect(app.layout("id:composer")!.x - shell.x).toBe(52);
  expect(app.layout("发送")).toBe(null);
  await app.paste("composer", { text: "第一行\n第二行\n第三行" });
  await app.wait(180);
  expect(height()).toBeGreaterThan(initial);
  await app.press("发送");
  await app.wait(1100);
  expect(app.value("composer")).toBe("");
  expect(height()).toBe(initial);
  await app.type("composer", "只回复 OK");
  const send = app.layout("发送")!;
  expect(shell.x + shell.width - send.x - send.width / 2).toBe(30);
  await app.press("发送");
  await app.wait(100);
  expect(app.layout("id:reply-in-progress")).toBe(null);
  await app.wait(330);
  expect(app.layout("id:reply-in-progress")!.height).toBe(44);
  await app.waitFor("text:OK");
  expect(app.layout("id:reply-in-progress")).toBe(null);
});

test("主聊天等待首段、流式更新、完成时都与旁聊隔离", async () => {
  const base = "http://127.0.0.1:3090/v1";
  let phase = 0;
  const app = await open("../App.tsx", {
    width: 1280, height: 860, clock: {},
    network: {
      [base + "/bootstrap"]: { body: { profile: { userName: "你", assistantName: "oka" }, remoteStatus: {} } },
      ["POST " + base + "/chat/send"]: () => {
        phase = 1;
        return { status: 202, body: { messageId: "sent" } };
      },
      [base + "/chat/snapshot"]: () => {
        const messages = [
          { id: "initial", role: "assistant", status: "complete", createdAt: 100,
            blocks: [{ type: "text", markdown: "模拟会话就绪" }] },
          { id: "sent", role: "user", status: "complete", createdAt: 101,
            blocks: [{ type: "text", markdown: "今天的安排" }] },
          { id: "reply", role: "assistant", status: phase === 2 ? "streaming" : "complete", createdAt: 102,
            blocks: [{ type: "text", markdown: phase === 2 ? "早上开会" : "早上开会，下午复盘" }] },
        ];
        return { body: { messages: messages.slice(0, phase + 1), tasks: [], decisions: [] } };
      },
    },
  });
  await app.waitFor("模拟会话就绪");
  await app.type("composer", "今天的安排");
  await app.submit("composer");
  await app.waitFor("id:reply-in-progress");
  const typing = app.layout("id:reply-in-progress")!;
  expect(typing.width).toBe(62);
  expect(typing.height).toBe(44);
  phase = 2;
  await app.waitFor("早上开会");
  expect(app.layout("停止生成")!.width).toBe(32);
  await app.type("composer", "主聊天下一条草稿");
  expect(app.layout("发送")).not.toBe(null);
  expect(app.texts().filter((text) => text === "今天的安排")).toHaveLength(1);
  await app.press("新建旁聊");
  expect(app.layout("id:reply-in-progress")).toBe(null);
  await app.type("composer", "完全独立的旁聊草稿");
  phase = 3;
  await app.wait(250);
  expect(app.texts()).not.toContain("早上开会，下午复盘");
  expect(app.value("composer")).toBe("完全独立的旁聊草稿");
  await app.press("主聊天");
  await app.waitFor("早上开会，下午复盘");
  expect(app.texts()).not.toContain("早上开会");
  expect(app.value("composer")).toBe("主聊天下一条草稿");
  expect(app.layout("id:reply-in-progress")).toBe(null);
});

test("向上翻阅历史时，末条回复增长不会把阅读位置拉回底部", async () => {
  const base = "http://127.0.0.1:3090/v1";
  const history = Array.from({ length: 32 }, (_, index) => ({
    id: "history_" + index, createdAt: 100 + index, role: "user", status: "complete",
    blocks: [{ type: "text", markdown: "历史记录 " + index }],
  }));
  let complete = false;
  const app = await open("../App.tsx", {
    width: 1060, height: 660, clock: {}, reducedMotion: true,
    network: {
      [base + "/bootstrap"]: { body: { profile: { userName: "你", assistantName: "oka" }, remoteStatus: {} } },
      [base + "/chat/snapshot"]: () => ({ body: {
        messages: [...history, {
          id: "answer", createdAt: 200, role: "assistant", status: complete ? "complete" : "streaming",
          blocks: [{ type: "text", markdown: complete ? "回复结束" + "，补充内容".repeat(50) : "正在整理" }],
        }],
        tasks: [], decisions: [],
      } }),
    },
  });
  await app.waitFor("正在整理");
  await app.scroll("id:chat-messages", -620);
  await app.waitFor("回到最新消息");
  complete = true;
  await app.wait(250);
  expect(app.layout("回到最新消息")).not.toBe(null);
  await app.press("回到最新消息");
  await app.waitUntil(() => app.texts().some((s) => s.includes("回复结束")));
  expect(app.layout("回到最新消息")).toBe(null);
});

test("消息长按回应、引用和跳转原消息", async () => {
  const app = await open("../App.tsx", { network: {}, width: 1350, height: 930 });
  await app.longPress("Q4 核心渠道概览");
  await app.press("回应 ⭐");
  expect(app.texts()).toContain("⭐");

  await app.longPress("Q4 核心渠道概览");
  await app.press("引用");
  await app.type("id:composer", "按这个思路继续");
  await app.submit("id:composer");
  expect(app.value("id:composer")).toBe("");
  expect(app.texts()).toContain("按这个思路继续");
  await app.press("定位引用消息");
  const heading = app.layout("Q4 核心渠道概览")!;
  const viewport = app.layout("id:chat-messages")!;
  expect(heading.y).toBeGreaterThan(viewport.y + 98);
  expect(heading.y + heading.height).toBeLessThan(viewport.y + viewport.height);
});

test("附件可单独发送，也可在发送前移除", async () => {
  const app = await open("../App.tsx", { network: {}, width: 390, height: 844 });
  const files = [new URL("../nsh.json", import.meta.url).href];
  app.onPick(() => [{ name: "计划.txt", type: "text/plain", data: new Uint8Array([111, 107]) }]);
  await app.press("添加附件");
  await app.press("文件");
  await app.waitFor("移除 计划.txt");
  await app.press("移除 计划.txt");
  await app.longPress("添加附件");
  expect(app.texts()).toContain("仿真剧本");
  await app.press("上传文件");
  await app.waitFor("移除 计划.txt");
  await app.press("移除 计划.txt");
  await app.paste("id:composer", { files });
  await app.press("移除 nsh.json");
  expect(app.texts()).not.toContain("nsh.json");

  await app.paste("id:composer", { files });
  await app.press("发送");
  expect(app.texts()).toContain("nsh.json");
  expect(app.texts().some((text) => text.includes("已将 1 个附件保存在本机"))).toBe(true);
});

test("PDF 预览切换正文、实际缩放并在小屏显示翻页按钮", async () => {
  const app = await open("../App.tsx", { network: {}, width: 1350, height: 930 });
  await app.press("Q4 运营复盘报告.pdf");
  await app.press("隐藏缩略图");
  const originalWidth = app.layout("id:preview-page")!.width;
  await app.press("下一页");
  expect(app.texts()).toContain("2 / 6");
  expect(app.texts()).toContain("渠道表现");
  await app.press("放大");
  expect(app.texts()).toContain("110%");
  expect(app.layout("id:preview-page")!.width).toBeGreaterThan(originalWidth);

  await app.setViewport(390, 844);
  await app.press("重置缩放");
  await app.press("上一页");
  expect(app.texts()).toContain("1 / 6");
  expect(app.layout("id:preview-page")!.width).toBeLessThan(390);
  await app.press("关闭预览");
  expect(app.layout("id:preview-page")).toBe(null);
});
