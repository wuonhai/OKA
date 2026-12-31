import { createHash } from "crypto";
import { exists, mkdir, readFile, unlink, writeFile } from "fs/promises";
import process from "process";
import { Storage } from "nsh";
import type { ChatAttachmentRef } from "../protocol/types";

// NSH maps dataDir to the app's native directory or the origin's private
// filesystem (OPFS). NSH 0.12 raises single writeFile cap to 64 MiB; chunked
// 4 MiB writes keep memory bounded for up to 50 MiB chat files.
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const CHUNK = 4 * 1024 * 1024;
const dir = process.dataDir ? process.dataDir + "/oka-uploads" : null;
const storageKey = (key: string) => "oka.attachment.v1." + key;
const part = (key: string, index: number) => dir + "/" + key + "." + index;
const parts = (size: number) => Math.max(1, Math.ceil(size / CHUNK));

export type LocalAttachment = ChatAttachmentRef & { localKey?: string };

// A chat receipt is not a filesystem path. Derive an opaque key, scoped to
// this profile and message, for each individual file, including duplicates.
export function attachmentKey(account: string, thread: string, message: string, ref: ChatAttachmentRef) {
  return createHash("sha256").update(JSON.stringify([account, thread, message, ref.id, ref.name, ref.mime, ref.size])).digest("hex");
}

export function localKey(account: string, thread: string, message: string, ref: LocalAttachment) {
  return ref.localKey && ref.localKey === attachmentKey(account, thread, message, ref) ? ref.localKey : undefined;
}

function validate(key: string, size: number) {
  if (!/^[0-9a-f]{64}$/.test(key) || !Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES)
    throw new Error("附件记录无效");
}

export async function removeOriginal(key: string, size: number) {
  validate(key, size);
  if (!dir) return Storage.removeItem(storageKey(key));
  for (let i = 0; i < parts(size); ++i) {
    try { await unlink(part(key, i)); }
    catch (error) { if ((error as { code?: string }).code !== "ENOENT") throw error; }
  }
}

export async function hasOriginal(key: string, size: number) {
  validate(key, size);
  if (!dir) return (await Storage.getItem(storageKey(key))) !== null;
  for (let i = 0; i < parts(size); ++i) if (!(await exists(part(key, i)))) return false;
  return true;
}

export async function persistOriginal(key: string, file: File) {
  validate(key, file.size);
  // The virtual test host has no data directory. Use its isolated Storage,
  // never encode file bytes into the message history.
  if (!dir) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return Storage.setItem(storageKey(key), btoa(binary));
  }
  await mkdir(dir, { recursive: true });
  for (let i = 0; i < parts(file.size); ++i) {
    const bytes = await file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer();
    await writeFile(part(key, i), new Uint8Array(bytes));
  }
}

export async function loadOriginal(key: string, size: number, name: string, type: string) {
  validate(key, size);
  const chunks: Uint8Array[] = [];
  if (!dir) {
    const base64 = await Storage.getItem(storageKey(key));
    if (base64 === null) return;
    chunks.push(Uint8Array.from(atob(base64), c => c.charCodeAt(0)));
  } else {
    for (let i = 0; i < parts(size); ++i) {
      const chunk = await readFile(part(key, i));
      if (chunk.length !== Math.min(size - i * CHUNK, CHUNK)) return;
      chunks.push(chunk);
    }
  }
  const file = new File(chunks, name, { type });
  return file.size === size ? file : undefined;
}
