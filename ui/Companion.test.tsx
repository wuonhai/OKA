import { expect, open, test, type App } from "nsh/test";

const offline = { network: {}, width: 360, height: 720, reducedMotion: true };
const localName = "oka.identity.local.name";
const localAvatar = "oka.identity.local.avatar";
const black = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const white = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==";
const png = (base64: string) => ({
  name: "avatar.png",
  type: "image/png",
  data: Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
});

async function editInSettings(app: App, entry: "修改名称" | "更换头像") {
  await app.keyboard.press("mod+,");
  await app.press("助手资料");
  await app.press("id:companion-panel >> " + entry);
}

async function expandIsland(app: App) {
  await app.press("id:dynamic-island");
  await app.waitFor("收起详情");
}

test("宽屏头像和名称通过灵动岛填入聊天草稿，发送名称后在本机更新", async () => {
  const app = await open("./App.tsx", { ...offline, width: 1288, height: 912 });
  expect(app.shows("更换头像")).toBe(false);
  expect(app.shows("修改名称")).toBe(false);
  await expandIsland(app);
  await app.press("更换头像");
  expect(app.value("composer")).toBe("把虚拟形象改成 ");
  expect(app.picks()).toHaveLength(0);
  expect(app.layout("id:companion-panel")).toBe(null);
  await app.clear("composer");
  await expandIsland(app);
  await app.press("修改名称");
  expect(app.value("composer")).toBe("把你的名称改为 ");
  expect(app.storage()[localName]).toBeUndefined();
  await app.type("composer", "小橘");
  await app.submit("composer");
  await app.waitUntil(() => app.storage()[localName] === "小橘");
  await expandIsland(app);
  expect(app.texts()).toContain("小橘");
});

test("窄屏资料页可展开预定任务，从头像或名称菜单返回聊天继续修改", async () => {
  const app = await open("./App.tsx", { ...offline, colorScheme: "dark" });
  await expandIsland(app);
  await app.press("助手资料");
  await app.waitFor("id:profile-sheet");
  expect(app.texts()).toContain("在线");
  await app.press("2项预定任务");
  expect(app.texts()).toContain("工作日早间简报");
  await app.press("2项预定任务");
  expect(app.texts()).not.toContain("工作日早间简报");
  await app.press("编辑助手资料");
  await app.press("更换虚拟形象");
  expect(app.layout("id:profile-sheet")).toBe(null);
  expect(app.picks()).toHaveLength(0);
  expect(app.value("composer")).toBe("把虚拟形象改成 ");
  await app.clear("composer");
  await expandIsland(app);
  await app.press("助手资料");
  await app.press("编辑助手名称");
  await app.press("编辑名称");
  expect(app.layout("id:profile-sheet")).toBe(null);
  expect(app.value("composer")).toBe("把你的名称改为 ");
  expect(app.storage()[localName]).toBeUndefined();
  await expandIsland(app);
  await app.press("助手资料");
  await app.press("关闭助手资料");
  expect(app.value("composer")).toBe("把你的名称改为 ");
});

test("离线编辑名称时拒绝空值，保存后更新灵动岛和本机记录", async () => {
  const app = await open("./App.tsx", offline);
  await editInSettings(app, "修改名称");
  await app.clear("profile-name");
  await app.press("保存名称");
  expect(app.texts()).toContain("请填写名称");
  await app.type("profile-name", "  小橘  ");
  await app.submit("profile-name");
  await app.waitUntil(() => app.storage()[localName] === "小橘");
  await expandIsland(app);
  expect(app.texts()).toContain("小橘");
  await app.press("收起详情");
  await editInSettings(app, "修改名称");
  expect(app.value("profile-name")).toBe("小橘");
  await app.press("恢复跟随账号");
  expect(app.storage()[localName]).toBeUndefined();
  await expandIsland(app);
  expect(app.texts()).toContain("oka");
});

test("重启时只读取当前账号的资料，恢复跟随后使用账号名", async () => {
  const profile = { userName: "Lin", assistantName: "oka", communicationStyle: "", onboardingCompleted: true };
  const app = await open("./App.tsx", {
    width: 1288,
    height: 912,
    storage: {
      [localName]: "离线别名",
      [localAvatar]: "data:image/png;base64," + black,
      "oka.identity.user.Lin.name": "小林",
    },
    network: {
      "*/v1/bootstrap": { body: { profile, capabilities: {}, remoteStatus: {} } },
    },
  });
  await app.waitFor("id:dynamic-island");
  await expandIsland(app);
  await app.waitUntil(() => app.texts().includes("小林"));
  expect(app.texts()).not.toContain("离线别名");
  await app.press("收起详情");
  await editInSettings(app, "更换头像");
  expect(app.texts()).not.toContain("恢复默认头像");
  await app.press("关闭窗口");
  await editInSettings(app, "修改名称");
  await app.press("恢复跟随账号");
  await expandIsland(app);
  expect(app.texts()).toContain("Lin");
  expect(app.storage()[localName]).toBe("离线别名");
  expect(app.storage()["oka.identity.user.Lin.name"]).toBeUndefined();
});

test("系统照片选择器可取消，预览后可保存和替换头像", async () => {
  const app = await open("./App.tsx", offline);
  await editInSettings(app, "更换头像");
  app.onPick(() => null);
  await app.press("从本机选择照片");
  expect(app.picks()[0].kind).toBe("images");
  expect(app.texts()).not.toContain("保存头像");
  for (const color of [black, white]) {
    app.onPick(() => [png(color)]);
    await app.press("从本机选择照片");
    await app.waitFor("保存头像");
    const url = "data:image/png;base64," + color;
    expect(app.storage()[localAvatar]).not.toBe(url);
    await app.press("保存头像");
    await app.waitUntil(() => app.storage()[localAvatar] === url);
    await editInSettings(app, "更换头像");
  }
  expect(app.texts()).toContain("恢复默认头像");
});

test("本机头像可在重启后恢复，撤销预览不覆盖旧照片，重置时保留名称", async () => {
  const stored = "data:image/png;base64," + black;
  const app = await open("./App.tsx", {
    ...offline,
    storage: { [localName]: "小橘", [localAvatar]: stored },
  });
  await app.waitFor("id:dynamic-island");
  await expandIsland(app);
  await app.waitUntil(() => app.texts().includes("小橘"));
  await app.press("收起详情");
  await editInSettings(app, "更换头像");
  expect(app.texts()).toContain("恢复默认头像");
  app.onPick(() => [png(white)]);
  await app.press("从本机选择照片");
  await app.waitFor("保存头像");
  await app.press("关闭窗口");
  expect(app.storage()[localAvatar]).toBe(stored);
  await editInSettings(app, "更换头像");
  await app.press("恢复默认头像");
  expect(app.storage()[localAvatar]).toBeUndefined();
  expect(app.storage()[localName]).toBe("小橘");
});
