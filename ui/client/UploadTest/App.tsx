import { mount, signal, Storage, Text } from "nsh";
import process from "process";
import { readdir } from "fs/promises";
import { OkaStore } from "../okaClient";

// The test host creates a fresh filesystem per open(). Dispose the old
// instance and reconstruct its chat and attachment index from disk, in the
// same isolated app directory. On the virtual host Storage stands in for it.
async function localRoundTrip() {
  const original = new OkaStore();
  await original.connect();
  const thread = original.createThread("独立资料测试");
  const size = process.dataDir ? 16 * 1024 * 1024 : 32768;
  const bytes = new Uint8Array(size);
  bytes[0] = 1;
  bytes[size / 4] = 2;
  bytes[size - 1] = 3;
  const video = await original.uploadFile(new File([bytes], "会议.mp4", { type: "video/mp4" }));
  const note = await original.uploadFile(new File(["本周会议笔记"], "摘要.txt", { type: "text/plain" }));
  if (!video || !note || !(await original.sendMessage("存档", [video, note]))) {
    throw new Error(original.toast() ?? "未能保存附件");
  }
  original.dispose();

  const restored = new OkaStore();
  try {
    await restored.connect();
    const files = restored.library().filter(f => f.threadId === thread);
    const file = await restored.readLibraryFile(files[0]);
    if (!file) throw new Error("视频原件丢失");
    const copy = new Uint8Array(await file.arrayBuffer());
    if (copy.length !== size || copy[0] !== 1 || copy[size / 4] !== 2 || copy[size - 1] !== 3)
      throw new Error("分段存储后字节不一致");
    const preview = await restored.previewArtifact(files[1]);
    await restored.deleteThread(thread);
    if (process.dataDir && (await readdir(process.dataDir + "/oka-uploads")).length)
      throw new Error("删除旁聊后残留文件");
    return preview.text;
  } finally { restored.dispose(); }
}

async function onlinePreview() {
  const store = new OkaStore();
  try {
    await store.connect();
    if (store.awaitingReply()) throw new Error("已恢复的附件不应重新等待回复");
    return (await store.previewArtifact(store.library()[0])).text;
  } finally { store.dispose(); }
}

function App() {
  const status = signal("加载中");
  void Storage.getItem("fixture").then(mode => mode === "server" ? onlinePreview() : localRoundTrip())
    .then(text => status.set(text ?? "预览为空")).catch(error => status.set(String(error)));
  return <Text>{status()}</Text>;
}

mount(App);
