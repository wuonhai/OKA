import { platform, signal } from "nsh";
import { attachmentKey, hasOriginal, loadOriginal, localKey, persistOriginal, removeOriginal, type LocalAttachment } from "./attachmentFiles";
import type {
  Artifact, ArtifactKind, ArtifactPreviewMode, ChatAttachmentRef, ChatMessage, DocumentPreviewPayload,
} from "../protocol/types";

export interface LibraryItem extends Artifact {
  source: "assistant" | "user";
  threadId: string;
  threadTitle: string;
  messageId: string;
  attachmentId?: string;
  localKey?: string;
  metadataOnly: boolean;
  downloadable: boolean;
}

type Thread = { id: string; title: string; messages: ChatMessage[]; legacyLocal?: boolean };
type SavedFile = { file: File; threadId: string; messageId: string; localKey?: string; imageUrl?: string };
const canSaveFile = platform.desktop && platform.os !== "web";
const remotePath = (ref: ChatAttachmentRef) => /^[a-zA-Z0-9_-]+$/.test(ref.id)
  && ref.url === "/v1/uploads/" + ref.id ? ref.url : "";
const uploadId = (thread: string, id: string) => "upload:" + encodeURIComponent(thread) + ":" + encodeURIComponent(id);
const basename = (name: string) => name.split(/[\\/]/).pop()?.trim() || "附件";

function kindOf(ref: ChatAttachmentRef): ArtifactKind {
  if (/^image\//i.test(ref.mime) || /\.(png|jpe?g|gif|webp|bmp|avif|heic|tiff?)$/i.test(ref.name)) return "image";
  if (/^video\//i.test(ref.mime) || /\.(mp4|mov|m4v|webm|avi|mkv)$/i.test(ref.name)) return "video";
  if (/spreadsheet|ms-excel/i.test(ref.mime) || /\.(xlsx?|csv|tsv|ods)$/i.test(ref.name)) return "sheet";
  return "file";
}

function previewOf(ref: ChatAttachmentRef, kind: ArtifactKind): ArtifactPreviewMode {
  if (kind === "image") return /svg/i.test(ref.mime) || /\.svg$/i.test(ref.name) ? "download_only" : "image";
  if (/^text\/|^application\/(json|xml)/i.test(ref.mime) ||
      /\.(txt|md|markdown|csv|tsv|log|json|xml|yaml|yml|js|ts|py|css|html?)$/i.test(ref.name)) return "text";
  return "download_only";
}

// Receipts may exist even when a user cancels a send, or the POST fails.
// Only an acknowledged message may make the associated file available.
// Local sends write files before publishing references. Remote sends use the
// acknowledged chat receipt to retrieve the same bytes on another client.
export class LibraryUploads {
  private readonly staged = new WeakMap<ChatAttachmentRef, File>();
  private readonly saved = signal(new Map<string, SavedFile>());
  private readonly legacy = new Set<string>();

  stage(ref: LocalAttachment, file: File) {
    this.staged.set(ref, file);
    return ref;
  }

  stagedFile(ref: ChatAttachmentRef): File | undefined {
    return this.staged.get(ref);
  }

  // Early mock servers only return metadata. Retain a local copy for those
  // receipts, and look it up again by the account and stable server IDs.
  async restoreLegacy(account: string, messages: ChatMessage[]) {
    for (const message of messages) for (const ref of message.attachments ?? []) {
      if (ref.url || message.role !== "user") continue;
      const key = attachmentKey(account, "main", message.id, ref);
      if (!this.legacy.has(key) && await hasOriginal(key, ref.size).catch(() => false)) this.legacy.add(key);
    }
  }

  legacyKey(account: string, message: string, ref: ChatAttachmentRef) {
    const key = attachmentKey(account, "main", message, ref);
    return this.legacy.has(key) ? key : undefined;
  }

  async prepare(account: string, thread: string, message: string, refs: ChatAttachmentRef[], online = false) {
    const ready: LocalAttachment[] = [];
    try {
      for (const ref of refs) {
        const file = this.staged.get(ref);
        if (!file || (online && ref.url)) {
          ready.push(ref);
          continue;
        }
        const key = attachmentKey(account, thread, message, ref);
        const stored = { ...ref, localKey: key };
        ready.push(stored);
        this.staged.set(stored, file);
        await persistOriginal(key, file);
      }
      if (online) for (const ref of ready) if (ref.localKey) this.legacy.add(ref.localKey);
      return ready;
    } catch (error) {
      await this.erase(account, thread, message, ready);
      throw error;
    }
  }

  async erase(account: string, thread: string, message: string, refs: LocalAttachment[]) {
    for (const ref of refs) {
      const key = localKey(account, thread, message, ref);
      if (key) await removeOriginal(key, ref.size);
    }
  }

  commit(threadId: string, messageId: string, refs: LocalAttachment[]) {
    if (!refs.length) return;
    const entries = new Map(this.saved());
    for (const ref of refs) {
      const file = this.staged.get(ref);
      if (!file) continue;
      this.staged.delete(ref);
      const id = uploadId(threadId, ref.id);
      this.remove(entries, id);
      entries.set(id, { file, threadId, messageId, localKey: ref.localKey });
    }
    // Keep large videos from retaining unbounded amounts of browser or native memory.
    let bytes = 0;
    for (const entry of entries.values()) bytes += entry.file.size;
    for (const [id, entry] of entries) {
      if (bytes <= 64 * 1024 * 1024 && entries.size <= 128) break;
      bytes -= entry.file.size;
      this.remove(entries, id);
    }
    this.saved.set(entries);
  }

  private remove(entries: Map<string, SavedFile>, id: string) {
    const url = entries.get(id)?.imageUrl;
    if (url) URL.revokeObjectURL(url);
    entries.delete(id);
  }

  clear(threadId?: string) {
    if (!threadId || threadId === "main") this.legacy.clear();
    const entries = new Map(this.saved());
    for (const [id, entry] of entries) {
      if (!threadId || threadId === entry.threadId) this.remove(entries, id);
    }
    this.saved.set(entries);
  }

  get(artifact: Artifact) {
    const entry = this.saved().get(artifact.id);
    return entry && entry.localKey === ("localKey" in artifact ? artifact.localKey : undefined) &&
      "messageId" in artifact && artifact.messageId === entry.messageId &&
      "threadId" in artifact && artifact.threadId === entry.threadId && artifact.size === entry.file.size
      ? entry : undefined;
  }

  async read(item: LibraryItem, fetchOriginal: (path: string) => Promise<Uint8Array | undefined>,
    valid: () => boolean) {
    const cached = this.get(item);
    if (cached) return cached.file;
    if (!item.attachmentId) return;
    let file: File | undefined;
    if (item.localKey) file = await loadOriginal(item.localKey, item.size, item.title, item.mime);
    else if (item.downloadUrl) {
      const bytes = await fetchOriginal(item.downloadUrl);
      if (bytes?.length === item.size) file = new File([bytes], item.title, { type: item.mime });
    }
    if (!file || !valid()) return;
    // Only keep a bounded working set in memory. Eviction never removes
    // durable originals, and a second reader reuses the first reader's URL.
    const previous = this.get(item);
    if (previous) return previous.file;
    this.commit(item.threadId, item.messageId, [
      this.stage({ id: item.attachmentId, size: item.size, name: item.title, mime: item.mime, localKey: item.localKey }, file),
    ]);
    return file;
  }

  async preview(artifact: Artifact): Promise<DocumentPreviewPayload> {
    const entry = this.get(artifact);
    const artifactId = artifact.id;
    if (entry && artifact.previewMode === "image") {
      entry.imageUrl ??= URL.createObjectURL(entry.file);
      return { artifactId, mode: "image", imageUrl: entry.imageUrl };
    }
    if (entry && artifact.previewMode === "text") {
      const limit = 48 * 1024;
      const bytes = await entry.file.slice(0, limit).arrayBuffer();
      const clipped = entry.file.size > limit;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: clipped });
      if (!text.includes("\0")) return { artifactId, mode: "text", text: clipped ? text + "\n\n…（仅预览开头部分）" : text };
    }
    return { artifactId, mode: "download_only" };
  }
}

// Use message references as the source of truth. The artifact catalogue
// supplies preview metadata but can also contain unrelated workspace files.
export function chatLibrary(
  threads: Thread[], artifacts: Artifact[], uploads: LibraryUploads, mock: boolean, connected = true, account = "",
) {
  const catalogue = new Map(artifacts.map((a) => [a.id, a]));
  const files = new Map<string, LibraryItem>();
  function put(item: LibraryItem) {
    const previous = files.get(item.id);
    if (!previous || item.createdAt > previous.createdAt) files.set(item.id, item);
  }
  for (const thread of threads) for (const message of thread.messages) {
    if (message.role === "system" || message.status === "error" || message.status === "streaming") continue;
    const origin = {
      source: message.role, threadId: thread.id, threadTitle: thread.title,
      messageId: message.id, createdAt: message.createdAt,
    };
    if (message.role === "assistant") {
      for (const block of message.blocks) {
        if (block.type !== "artifact" && block.type !== "image" && block.type !== "video") continue;
        const id = block.artifact_id;
        if (!id) continue;
        const file = catalogue.get(id);
        if (file) {
          const mockMedia = mock && (file.kind === "image" || file.kind === "video");
          put({ ...file, ...origin, metadataOnly: mockMedia || file.previewMode === "download_only",
            downloadable: !mockMedia && !!file.downloadUrl && (connected || (mock && canSaveFile)) });
        } else {
          // A snapshot can arrive before its catalogue entry, or the source
          // may be gone. A chat reference alone is not a downloadable file.
          const fallback = block.type === "image" ? block.alt || "图片" :
            block.title || (block.type === "video" ? "视频" : "文件");
          put({
            ...origin, id, kind: block.type === "artifact" ? block.kind : block.type,
            title: basename(fallback), taskId: message.taskId ?? "", taskTitle: thread.title, relPath: "",
            mime: block.type === "artifact" ? block.mime : block.type + "/*",
            size: block.type === "artifact" ? block.size : 0, previewMode: "download_only",
            downloadUrl: "", metadataOnly: true, downloadable: false,
          });
        }
      }
    }
    for (const ref of message.attachments ?? []) {
      if (!ref.id) continue;
      const kind = kindOf(ref);
      const item: LibraryItem = {
        ...origin, id: uploadId(thread.id, ref.id), attachmentId: ref.id,
        title: basename(ref.name), mime: ref.mime || "application/octet-stream", size: ref.size, kind,
        taskId: message.taskId ?? "", taskTitle: thread.title, relPath: "",
        downloadUrl: "", previewMode: "download_only", metadataOnly: true, downloadable: false,
      };
      const online = connected && (thread.id === "main" || (!mock && !thread.legacyLocal));
      if (online && !ref.url) item.localKey = uploads.legacyKey(account, message.id, ref);
      else if (online) item.downloadUrl = remotePath(ref);
      else item.localKey = localKey(account, thread.id, message.id, ref);
      if (item.downloadUrl || item.localKey || uploads.get(item)) {
        item.previewMode = previewOf(ref, kind);
        item.metadataOnly = item.previewMode === "download_only";
        item.downloadable = platform.os === "web" ||
          (canSaveFile && (item.size <= 50 * 1024 * 1024 || !!item.downloadUrl));
      }
      put(item);
    }
  }
  return Array.from(files.values()).sort((a, b) => b.createdAt - a.createdAt);
}
