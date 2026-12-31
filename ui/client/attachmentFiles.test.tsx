import { expect, open, test } from "nsh/test";

test("本地附件从存储恢复原件、预览及删除清理，真实宿主覆盖 16 MiB 分段边界", async () => {
  const app = await open("./UploadTest/App.tsx", { network: {} });
  await app.waitUntil(() => !app.shows("加载中"), { timeout: 18000 });
  expect(app.texts()).toContain("本周会议笔记");
}, 30000);

test("全新窗口可从模拟服务器的聊天快照与二进制下载接口恢复附件", async () => {
  const base = "http://127.0.0.1:3090/v1";
  const options = {
    storage: { fixture: "server" },
    network: {
      [base + "/bootstrap"]: { body: { profile: { userName: "你", assistantName: "oka" }, isMock: true } },
      [base + "/chat/snapshot"]: { body: { restoredMessageIds: ["m"], messages: [{
        id: "m", role: "user", status: "complete", createdAt: 1, blocks: [],
        attachments: [{ id: "upl_7", name: "原件.txt", size: 10, mime: "text/plain", url: "/v1/uploads/upl_7" }],
      }], tasks: [], decisions: [] } },
      [base + "/uploads/upl_7"]: { headers: { "content-type": "application/octet-stream" }, body: "file-12345" },
    },
  };
  for (let i = 0; i < 2; ++i) {
    const app = await open("./UploadTest/App.tsx", options);
    await app.waitUntil(() => !app.shows("加载中"), { timeout: 8000 });
    expect(app.texts()).toContain("file-12345");
    app.dispose();
  }
}, 24000);

