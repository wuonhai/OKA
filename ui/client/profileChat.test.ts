import { Image, Storage } from "nsh";
import { expect, open, test } from "nsh/test";
import { identityKey, profileDraft } from "./identity";
import { OkaStore } from "./okaClient";
import { profileRequest } from "./profileChat";

class ProfileStore extends OkaStore {
  sent: string[] = [];
  protected override async request<T>(path: string, init?: RequestInit): Promise<T | null> {
    if (path === "/v1/chat/snapshot") return { messages: [], tasks: [], decisions: [] } as T;
    if (init?.method === "POST") this.sent.push(path + " " + init.body);
    return path === "/v1/chat/send" ? { messageId: "sent" } as T : null;
  }
}

async function openStore(userName: string, mode: "offline" | "mock" | "live") {
  const store = new ProfileStore();
  await store.connect();
  store.connected.set(mode !== "offline");
  store.bootstrap.update((boot) => ({
    ...boot, isMock: mode !== "live", profile: { ...boot.profile, userName },
  }));
  await store.syncChat();
  return { store, key: identityKey(store.bootstrap().profile) };
}

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const photo = () => new File([Uint8Array.from(atob(pixel), (c) => c.charCodeAt(0))], "private.png", { type: "image/png" });

test("资料指令与目标、咨询、拒绝修改等内容互不干扰", () => {
  expect(profileDraft("name")).toBe("把你的名称改为 ");
  expect(profileDraft("avatar")).toBe("把虚拟形象改成 ");
  for (const line of ["请把目标“跑步”改名为散步", "每天早上八点提醒我喝水", "新建目标跑步",
    "如何更改头像", "把你的名字改成什么比较好？", "不要更换头像", "天气怎么样", "分析本月预算"]) {
    expect(profileRequest(line)).toBeUndefined();
    expect(profileRequest(line, "name")).toBeUndefined();
  }
  for (const line of ["取消", "撤销", "算了吧", "先不改", "先不了", "不换了", "取消这次修改", "别改了", "先不要改了", "撤销刚才的修改"]) {
    expect(profileRequest(line, "name")).toEqual({ field: "cancel" });
    expect(profileRequest(line, "avatar")).toEqual({ field: "cancel" });
  }
  expect(profileRequest("先不改名字了", "name")).toEqual({ field: "cancel" });
  expect(profileRequest("别换头像了", "avatar")).toEqual({ field: "cancel" });
});

test("取消追问只影响指定会话，名称含 emoji 可保存，过长/换行/疑问句软退出并正常发送", async () => {
  const { store, key } = await openStore("PrivateFollowUp", "live");
  try {
    await store.sendMessage("修改名称");
    const side = store.createThread("旁聊");
    await store.sendMessage("更换头像");
    expect(store.pendingProfile("main")).toBe("name");
    expect(store.pendingProfile()).toBe("avatar");
    store.cancelPendingProfile("main");
    expect(store.pendingProfile("main")).toBeUndefined();
    expect(store.pendingProfile(side)).toBe("avatar");
    store.cancelPendingProfile();
    expect(store.expectsProfilePhoto("")).toBe(false);
    store.deleteThread(side);
    expect(store.sendProfileMessage("周五见")).toBeUndefined();
    await store.sendMessage("修改名称");
    await store.sendMessage("小猫🐈");
    expect(store.pendingProfile()).toBeUndefined();
    expect(await Storage.getItem(key + ".name")).toBe("小猫🐈");
    await store.sendMessage("修改名称");
    expect(await store.sendMessage("长".repeat(33))).toBe(true);
    expect(store.pendingProfile()).toBeUndefined();
    await store.sendMessage("修改名称");
    expect(await store.sendMessage("小猫\n小狗")).toBe(true);
    expect(store.pendingProfile()).toBeUndefined();
    await store.sendMessage("修改名称");
    await store.sendMessage("撤销");
    expect(store.pendingProfile()).toBeUndefined();
    expect(await store.sendMessage(profileDraft("name") + "小狗？")).toBe(true);
    expect(await Storage.getItem(key + ".name")).toBe("小猫🐈");
    expect(store.sent).toHaveLength(3);
    expect(store.sent[0]).toContain("长".repeat(33));
    expect(store.sent[1]).toContain("小猫\\n小狗");
    expect(store.sent[2]).toContain("小狗？");
  } finally {
    store.dispose();
    await Storage.removeItem(key + ".name");
  }
});

test("把虚拟形象改成 jkjk 后发送你好?或你好会软退出追问并正常发送给模型", async () => {
  const { store, key } = await openStore("SoftProfileExit", "live");
  try {
    expect(await store.sendMessage("把虚拟形象改成 jkjk")).toBe(true);
    expect(store.pendingProfile()).toBe("avatar");
    expect(store.expectsProfilePhoto("")).toBe(true);
    expect(store.expectsProfilePhoto("你好?")).toBe(false);
    expect(await store.sendMessage("你好?")).toBe(true);
    expect(store.pendingProfile()).toBeUndefined();
    expect(store.sent).toHaveLength(1);
    expect(store.sent[0]).toContain("你好?");

    expect(await store.sendMessage("更换头像")).toBe(true);
    expect(store.pendingProfile()).toBe("avatar");
    expect(await store.sendMessage("你好")).toBe(true);
    expect(store.pendingProfile()).toBeUndefined();
    expect(store.sent).toHaveLength(2);
    expect(store.sent[1]).toContain("你好");

    expect(await store.sendMessage("修改名称")).toBe(true);
    expect(store.pendingProfile()).toBe("name");
    expect(await store.sendMessage("你好")).toBe(true);
    expect(store.pendingProfile()).toBeUndefined();
    expect(store.sent).toHaveLength(3);
    expect(store.sent[2]).toContain("你好");
    expect(await Storage.getItem(key + ".name")).toBe(null);
    expect(await Storage.getItem(key + ".avatar")).toBe(null);
  } finally {
    store.dispose();
    await Storage.removeItem(key + ".name");
    await Storage.removeItem(key + ".avatar");
  }
});

test("名称可直接描述或分两轮修改，取消和恢复跟随账号都只作用于当前身份", async () => {
  const { store, key } = await openStore("ProfileTest1", "offline");
  try {
    await store.sendMessage(profileDraft("name") + "测试情况");
    expect(await Storage.getItem(key + ".name")).toBe("测试情况");
    await store.sendMessage("修改名称");
    await store.sendMessage("不用了");
    expect(await Storage.getItem(key + ".name")).toBe("测试情况");
    await store.sendMessage("修改名称");
    await store.stopChat();
    expect(store.sendProfileMessage("小林")).toBeUndefined();
    await store.sendMessage(profileDraft("name"));
    const id = store.createThread();
    await store.sendMessage("小橘");
    expect(await Storage.getItem(key + ".name")).toBe("测试情况");
    store.deleteThread(id);
    await store.sendMessage("小林");
    expect(await Storage.getItem(key + ".name")).toBe("小林");
    await store.sendMessage("修改名称");
    await store.sendMessage("天气怎么样？");
    expect(store.sendProfileMessage("小橘")).toBeUndefined();
    await store.sendMessage("恢复跟随账号");
    expect(await Storage.getItem(key + ".name")).toBe(null);
  } finally {
    store.dispose();
    await Storage.removeItem(key + ".name");
  }
});

test("在线 mock 头像对话支持图片直发和追问，格式错误或指令被删除时不上传", async () => {
  const { store, key } = await openStore("ProfileTest2", "mock");
  const decoder = Image.getSize;
  try {
    // nsh test has no image decoder. Only the exact mock pixel is valid.
    Image.getSize = async (src) => {
      if (src !== "data:image/png;base64," + pixel) throw new Error("Invalid PNG");
      return { width: 1, height: 1 };
    };
    expect(store.expectsProfilePhoto(profileDraft("avatar"))).toBe(true);
    const file = photo();
    expect(await store.sendProfileMessage(profileDraft("avatar"), [file])).toBe(true);
    expect(await Storage.getItem(key + ".avatar")).toBe("data:image/png;base64," + pixel);
    await store.sendMessage("恢复默认头像");
    expect(await Storage.getItem(key + ".avatar")).toBe(null);
    expect(await store.sendProfileMessage("普通消息", [file])).toBe(false);
    expect(await store.uploadFile(file)).toBe(null);
    expect(await store.sendMessage("更换头像", [{ id: "remote", name: "photo.png", mime: "image/png", size: 50 }])).toBe(false);
    expect(await store.sendProfileMessage("把头像换成这张好吗？", [photo()])).toBe(false);
    await store.sendMessage("帮我更换头像");
    expect(store.expectsProfilePhoto("")).toBe(true);
    expect(await store.sendProfileMessage("", [new File(["oops"], "fake.png", { type: "image/png" })])).toBe(false);
    expect(await Storage.getItem(key + ".avatar")).toBe(null);
    expect(await store.sendProfileMessage("就用这张吧", [photo()])).toBe(true);
    expect(await Storage.getItem(key + ".avatar")).toBe("data:image/png;base64," + pixel);
    expect(store.expectsProfilePhoto("")).toBe(false);
    expect(store.sent).toEqual([]);
  } finally {
    Image.getSize = decoder;
    store.dispose();
    await Storage.removeItem(key + ".avatar");
  }
});

test("真实服务模式只在本机完成资料对话，快照刷新后仍可追问，普通聊天照常发送", async () => {
  const { store, key } = await openStore("ProfileTest3", "live");
  try {
    await store.sendMessage("请修改名字");
    await store.syncChat();
    await store.sendMessage("小橘");
    const reply = store.messages().at(-1)!;
    await store.toggleReaction(reply.id, "👍");
    await store.syncChat();
    expect(await Storage.getItem(key + ".name")).toBe("小橘");
    expect(store.messages()).toHaveLength(4);
    expect(store.sent).toEqual([]);
    await store.sendMessage("普通聊天", [], reply.id);
    expect(store.sent).toHaveLength(1);
    expect(store.sent[0]).toContain("普通聊天");
    expect(store.sent[0]).not.toContain("profile_");
    expect(store.sent[0]).not.toContain("mockReply");
  } finally {
    store.dispose();
    await Storage.removeItem(key + ".name");
  }
});

async function verifyPhotoChat(platform: "web" | "windows" | "android" | "ios") {
  const base = "http://127.0.0.1:3090/v1";
  let posts = 0;
  const refused = () => { posts++; return { status: 503 }; };
  const app = await open("../App.tsx", {
    platform, width: 360, height: 740, clock: {}, reducedMotion: true,
    network: {
      [base + "/bootstrap"]: { body: {
        isMock: true, profile: { userName: "你", assistantName: "oka" }, remoteStatus: {},
      } },
      [base + "/chat/snapshot"]: { body: {
        messages: [{ id: "m", role: "assistant", status: "complete", createdAt: 50,
          blocks: [{ type: "text", markdown: "资料测试" }] }],
        tasks: [], decisions: [],
      } },
      ["POST " + base + "/uploads"]: refused,
      ["POST " + base + "/chat/send"]: refused,
    },
  });
  const choose = async () => {
    app.onPick(() => [{
      name: "private.png", type: "image/png",
      data: Uint8Array.from(atob(pixel), (c) => c.charCodeAt(0)),
    }]);
    await app.press("添加附件");
    await app.waitFor("移除 private.png");
    expect(app.picks().at(-1)?.kind).toBe("images");
  };
  const avatar = "oka.identity.local.avatar";
  await app.waitFor("资料测试");
  await app.type("composer", profileDraft("avatar"));
  await app.submit("composer");
  await app.waitUntil(() => app.texts().some((t) => t.includes("图片只保存在本机")));
  await choose();
  expect(app.storage()[avatar]).toBeUndefined();
  await app.press("发送");
  await app.waitUntil(() => app.storage()[avatar] === "data:image/png;base64," + pixel);
  expect(app.layout("移除 private.png")).toBe(null);
  await app.type("composer", profileDraft("avatar") + "猫咪可以吗？");
  await choose();
  await app.clear("composer");
  await app.press("发送");
  await app.waitFor("图片未上传。请发送“更换头像”或移除图片。");
  expect(app.layout("移除 private.png")).not.toBe(null);
  expect(posts).toBe(0);
}

test("窄屏对话追问头像后直接选图，按发送才生效，误删头像指令不会发送原照片", async () => {
  for (const platform of ["web", "windows", "ios", "android"] as const) await verifyPhotoChat(platform);
});

test("改名追问期间隔离旧草稿，完成或取消才恢复，手动恢复后按普通聊天发送", async () => {
  const app = await open("../App.tsx", {
    width: 1280, height: 840, clock: {}, reducedMotion: true,
    network: {
      "*/v1/bootstrap": { body: { profile: { userName: "你", assistantName: "oka" }, remoteStatus: {} } },
      "*/v1/chat/snapshot": { body: {
        messages: [{ id: "m", role: "assistant", status: "complete", createdAt: 50,
          blocks: [{ type: "text", markdown: "资料测试" }] }],
        tasks: [], decisions: [],
      } },
      "POST */v1/chat/send": { status: 503 },
    },
  });
  await app.waitFor("资料测试");
  await app.type("composer", "周五见");
  const ask = async () => {
    await app.press("id:dynamic-island");
    await app.waitFor("收起详情");
    await app.press("修改名称");
    await app.submit("composer");
    await app.waitUntil(() => app.value("composer") === "");
    expect(app.shows("恢复原草稿")).toBe(true);
  };
  const name = "oka.identity.local.name";
  await ask();
  await app.type("composer", "小橘");
  await app.submit("composer");
  await app.waitUntil(() => app.value("composer") === "周五见");
  expect(app.storage()[name]).toBe("小橘");
  await ask();
  await app.type("composer", "撤销");
  await app.submit("composer");
  await app.waitUntil(() => app.value("composer") === "周五见");
  expect(app.storage()[name]).toBe("小橘");
  await ask();
  await app.press("恢复原草稿");
  expect(app.value("composer")).toBe("周五见");
  expect(app.requests().some((r) => r.method === "POST")).toBe(false);
  await app.submit("composer");
  await app.waitFor("发送失败，请检查服务连接后重试");
  expect(app.requests().filter((r) => r.method === "POST")).toHaveLength(1);
  expect(app.storage()[name]).toBe("小橘");
});

test("头像追问不自动带回已暂存的旧照片，撤销后恢复附件", async () => {
  const app = await open("../App.tsx", { width: 1280, height: 840, network: {}, clock: {}, reducedMotion: true });
  await app.press("id:dynamic-island");
  await app.waitFor("收起详情");
  await app.press("更换头像");
  app.onPick(() => [{
    name: "旧照片.png", type: "image/png",
    data: Uint8Array.from(atob(pixel), (c) => c.charCodeAt(0)),
  }]);
  await app.press("添加附件");
  await app.waitFor("移除 旧照片.png");
  await app.clear("composer");
  await app.press("id:dynamic-island");
  await app.waitFor("收起详情");
  await app.press("更换头像");
  await app.submit("composer");
  await app.waitUntil(() => app.texts().some((t) => t.includes("图片只保存在本机")));
  expect(app.shows("移除 旧照片.png")).toBe(false);
  expect(app.shows("恢复原草稿")).toBe(true);
  await app.type("composer", "算了吧");
  await app.submit("composer");
  await app.waitFor("移除 旧照片.png");
  expect(app.storage()["oka.identity.local.avatar"]).toBeUndefined();
  expect(app.requests().some((r) => r.method === "POST")).toBe(false);
});
