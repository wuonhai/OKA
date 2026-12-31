import { Storage } from "nsh";
import { loadOriginal, removeOriginal } from "./attachmentFiles";
import { expect, test } from "nsh/test";
import type { Artifact, ChatMessage } from "../protocol/types";
import { chatLibrary, LibraryUploads } from "./library";
import { OkaStore } from "./okaClient";

class LibraryStore extends OkaStore {
  online = false;
  accepted = false;
  snapshot: ChatMessage[] = [];
  catalogue: Artifact[] = [];
  downloads: string[] = [];
  legacy = false;
  protected override async fetchUpload(path: string) {
    this.downloads.push(path);
    return new TextEncoder().encode("abc");
  }
  protected override async request<T>(path: string, init?: RequestInit): Promise<T | null> {
    if (!this.online) return null;
    if (path === "/v1/uploads") return { id: "upload1", name: "note.txt", mime: "text/plain", size: 3, url: this.legacy ? undefined : "/v1/uploads/upload1" } as T;
    if (path === "/v1/chat/send" && this.accepted) {
      this.snapshot = [{
        id: "sent", role: "user", status: "complete", createdAt: Date.now(),
        attachments: JSON.parse(String(init?.body)).attachments, blocks: [],
      }];
      return { messageId: "sent" } as T;
    }
    if (path === "/v1/chat/snapshot") return { messages: this.snapshot, tasks: [], decisions: [] } as T;
    if (path === "/v1/artifacts") return this.catalogue as T;
    if (path === "/v1/artifacts/brief/preview") return { artifactId: "brief", mode: "text", text: "最新进展" } as T;
    return null;
  }
}

test("资源库仅汇总聊天产物，跨会话重复引用保留最近来源，删除旁聊后恢复旧来源", async () => {
  const store = new LibraryStore();
  await store.connect();
  try {
    expect(store.library().map((a) => a.id).sort()).toEqual(["art_q4_report", "art_q4_sheet"]);
    expect(store.library()[0]).toMatchObject({ source: "assistant", threadId: "main" });
    const side = store.createThread("资料整理");
    await store.sendMessage("生成季度报告");
    store.renameThread(side, "渠道复盘");
    store.archiveThread(side, true);
    expect(store.library()).toHaveLength(2);
    expect(store.library()[0]).toMatchObject({ source: "assistant", threadId: side, threadTitle: "渠道复盘" });
    store.deleteThread(side);
    expect(store.library()[0]).toMatchObject({ threadId: "main", messageId: "msg_seed_2" });
  } finally {
    store.dispose();
    await Storage.removeItem("oka.side-chats.v1");
  }
});

test("上传成功并发出才收录，重开后可查看原件，聊天记录不嵌入头像或文件内容", async () => {
  const store = new LibraryStore();
  await store.connect();
  try {
    const side = store.createThread("素材");
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
    const photo = () => new File([Uint8Array.from(atob(pixel), (c) => c.charCodeAt(0))], "photo.png", { type: "image/png" });
    const avatar = photo();
    store.markAvatar(avatar);
    expect(await store.uploadFile(avatar)).toBe(null);
    const text = "只有原件中才有的内容";
    const note = new File([text], "note.txt", { type: "text/plain" });
    const refs = await Promise.all([note, photo(), new File(["data"], "file.csv"),
      new File(["video"], "clip.mov"), new File(["pdf"], "资料.pdf")].map((file) => store.uploadFile(file)));
    await store.uploadFile(new File(["cancel"], "未发送.txt"));
    expect(store.library().some((a) => a.source === "user")).toBe(false);
    expect(await store.sendMessage("", refs.map((ref) => ref!))).toBe(true);
    const files = store.library().filter((a) => a.source === "user");
    expect(files.map((f) => f.kind)).toEqual(["file", "image", "sheet", "video", "file"]);
    expect(files[0]).toMatchObject({ title: "note.txt", threadId: side, metadataOnly: false });
    expect(store.libraryFile(files[0])).toBe(note);
    expect(await store.previewArtifact(files[0])).toMatchObject({ mode: "text", text });
    const image = await store.previewArtifact(files[1]);
    expect(image.mode).toBe("image");
    expect(!!image.imageUrl).toBe(true);
    expect((await store.previewArtifact(files[4])).mode).toBe("download_only");
    const saved = await Storage.getItem("oka.side-chats.v1");
    expect(saved?.includes(text)).toBe(false);
    expect(saved?.includes(pixel)).toBe(false);
    const reopened = new LibraryStore();
    await reopened.connect();
    try {
      const item = reopened.library().find((a) => a.id === files[0].id)!;
      expect(item).toMatchObject({ title: "note.txt", metadataOnly: false });
      expect((await reopened.previewArtifact(item)).text).toBe(text);
      const uploads = reopened.library().filter(f => f.source === "user");
      expect((await reopened.previewArtifact(uploads[1])).mode).toBe("image");
      expect(await (await reopened.readLibraryFile(uploads[3]))?.text()).toBe("video");
      expect(await (await reopened.readLibraryFile(uploads[4]))?.text()).toBe("pdf");
      // Another profile must not gain access to this account's saved file.
      reopened.bootstrap.update(boot => ({...boot, profile: {...boot.profile, userName: "another"}}));
      expect(reopened.library().find(f => f.id === item.id)?.localKey).toBe(undefined);
      expect(await reopened.readLibraryFile(item)).toBe(undefined);
    } finally { reopened.dispose(); }
    await store.deleteThread(side);
    expect(await loadOriginal(files[0].localKey!, files[0].size, files[0].title, files[0].mime).catch(() => undefined)).toBe(undefined);
    expect(store.libraryFile(files[0])).toBe(undefined);
    expect(store.library().some((a) => a.source === "user")).toBe(false);
  } finally {
    store.dispose();
    await Storage.removeItem("oka.side-chats.v1");
  }
});

test("在线上传遇到消息发送失败时不显示，重试成功并刷新快照后仍可预览", async () => {
  const store = new LibraryStore();
  await store.connect();
  store.online = true;
  store.connected.set(true);
  try {
    const file = new File(["abc"], "note.txt", { type: "text/plain" });
    const ref = await store.uploadFile(file);
    expect(await store.sendMessage("", [ref!])).toBe(false);
    expect(store.library().some((a) => a.source === "user")).toBe(false);
    store.accepted = true;
    expect(await store.sendMessage("", [ref!])).toBe(true);
    await store.syncChat();
    expect(store.library()).toHaveLength(1);
    const item = store.library()[0];
    expect(item).toMatchObject({ source: "user", messageId: "sent", threadId: "main" });
    expect((await store.previewArtifact(item)).text).toBe("abc");
    expect(store.libraryFile({ ...item, size: 999 })).toBe(undefined);
    const reopened = new LibraryStore();
    try {
      reopened.online = true;
      reopened.connected.set(true);
      reopened.snapshot = store.snapshot;
      await reopened.syncChat();
      const record = reopened.library()[0];
      expect((await reopened.previewArtifact(record)).text).toBe("abc");
      expect((await reopened.previewArtifact(record)).text).toBe("abc");
      expect(reopened.downloads).toEqual(["/v1/uploads/upload1"]);
    } finally { reopened.dispose(); }
  } finally { store.dispose(); }
});

test("缺失文件与媒体使用真实会话元数据，排除系统消息、生成中和失败的回复", () => {
  const reply: ChatMessage = {
    id: "reply", role: "assistant", status: "complete", createdAt: 1,
    blocks: [
      { type: "image", artifact_id: "img", alt: "素材", url: "" },
      { type: "video", artifact_id: "vid", title: "视频", url: "" },
      { type: "artifact", artifact_id: "doc", title: "文档.pdf", size: 18, kind: "file", mime: "application/pdf" },
    ],
  };
  const messages: ChatMessage[] = [
    reply, { ...reply, createdAt: 2, role: "system" }, { ...reply, createdAt: 3, status: "streaming" },
    { ...reply, createdAt: 4, status: "error" },
  ];
  const files = chatLibrary([{ id: "main", title: "主聊天", messages }], [], new LibraryUploads(), true);
  expect(files.map((item) => item.kind)).toEqual(["image", "video", "file"]);
  expect(files.every((item) => item.createdAt === 1 && item.metadataOnly && !item.downloadable)).toBe(true);
  expect(files[2]).toMatchObject({ title: "文档.pdf", size: 18, mime: "application/pdf" });
});

test("在线发布后同步新文件，资源库只展示已在消息中交付的文件", async () => {
  const store = new LibraryStore();
  await store.connect();
  store.online = true;
  store.connected.set(true);
  try {
    const file: Artifact = {
      id: "brief", title: "项目简报.txt", taskId: "task", taskTitle: "整理进展",
      createdAt: 1, kind: "file", relPath: "", size: 12, mime: "text/plain", previewMode: "text",
      downloadUrl: "/v1/artifacts/brief/download",
    };
    store.catalogue = [file, { ...file, id: "internal", title: "临时记录.txt" }];
    store.snapshot = [{
      id: "published", role: "assistant", status: "complete", createdAt: 2,
      blocks: [{ type: "artifact", artifact_id: file.id, title: file.title, kind: file.kind, mime: file.mime, size: file.size }],
    }];
    await store.syncChat();
    expect(store.library()).toHaveLength(1);
    const item = store.library()[0];
    expect(item).toMatchObject({ id: "brief", source: "assistant", createdAt: 2, metadataOnly: false, downloadable: true });
    expect((await store.previewArtifact(item)).text).toBe("最新进展");
    store.catalogue = [];
    store.artifacts.set([]);
    expect(store.library()[0].metadataOnly).toBe(true);
    expect((await store.previewArtifact(store.library()[0])).mode).toBe("download_only");
  } finally { store.dispose(); }
});

test("旧 mock 不提供下载地址时将成功发送的原件保存在当前设备", async () => {
  const first = new LibraryStore();
  const next = new LibraryStore();
  first.online = next.online = first.accepted = first.legacy = true;
  first.connected.set(true);
  next.connected.set(true);
  try {
    const ref = await first.uploadFile(new File(["abc"], "note.txt", { type: "text/plain" }));
    expect(await first.sendMessage("备份", [ref!])).toBe(true);
    next.snapshot = first.snapshot;
    first.dispose();
    await next.syncChat();
    const item = next.library()[0];
    expect(item.title).toBe("note.txt");
    expect((await next.previewArtifact(item)).text).toBe("abc");
    expect(next.downloads).toHaveLength(0);
    await removeOriginal(item.localKey!, item.size);
  } finally {
    first.dispose();
    next.dispose();
  }
});

test("服务器资料只接受路径与当前上传编号严格对应的地址", async () => {
  const store = new LibraryStore();
  store.connected.set(true);
  store.online = true;
  store.snapshot = [{
    id: "broken", role: "user", createdAt: Date.now(), status: "complete", blocks: [],
    attachments: ["https://example.invalid/foo", "/v1/uploads/mismatch", "/v1/uploads/x?q=1"]
      .map((url, i) => ({ id: "u_" + i, url, name: "note.txt", size: 3, mime: "text/plain" })),
  }];
  try {
    await store.syncChat();
    expect(store.library()).toHaveLength(3);
    for (const file of store.library()) {
      expect(file.metadataOnly).toBe(true);
      expect(await store.readLibraryFile(file)).toBe(undefined);
    }
    expect(store.downloads).toHaveLength(0);
  } finally { store.dispose(); }
});
