import type { UserProfile } from "../types/index.ts";
import { readStorage, removeStorage, writeStorage } from "./storage.ts";

const PHOTO_LIMIT = 768 * 1024;

export interface LocalIdentityState {
  key: string;
  name: string;
  avatar: string;
}

let cached: LocalIdentityState = { key: "", name: "", avatar: "" };
const listeners = new Set<() => void>();

function notify() {
  for (const fn of listeners) fn();
}

export function subscribeIdentity(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getIdentityState(): LocalIdentityState {
  return cached;
}

export function identityKey(profile: UserProfile, accountScope?: string | null): string {
  const scope = accountScope?.trim();
  if (scope) return `oka.identity.scope.${encodeURIComponent(scope)}`;
  const user = profile.userName?.trim();
  return user && user !== "你" ? `oka.identity.user.${encodeURIComponent(user)}` : "oka.identity.local";
}

export function accountName(profile: UserProfile): string {
  const user = profile.userName?.trim();
  return user && user !== "你" ? user : profile.assistantName?.trim() || "oka";
}

export function displayName(profile: UserProfile, accountScope?: string | null): string {
  const key = identityKey(profile, accountScope);
  return (cached.key === key && cached.name) || accountName(profile);
}

export function followsAccount(profile: UserProfile, accountScope?: string | null): boolean {
  const key = identityKey(profile, accountScope);
  return !(cached.key === key && cached.name);
}

export function avatarSource(profile: UserProfile, accountScope?: string | null): string {
  const key = identityKey(profile, accountScope);
  return cached.key === key ? cached.avatar : "";
}

export function loadIdentity(profile: UserProfile, accountScope?: string | null): LocalIdentityState {
  const key = identityKey(profile, accountScope);
  const name = readStorage(`${key}.name`)?.trim() ?? "";
  const rawPhoto = readStorage(`${key}.avatar`) ?? "";
  const avatar = /^data:image\/(png|jpeg|webp|gif);base64,/.test(rawPhoto) ? rawPhoto : "";
  cached = { key, name, avatar };
  notify();
  return cached;
}

export function resetIdentity(): void {
  cached = { key: "", name: "", avatar: "" };
  notify();
}

export function clearIdentityForScope(profile: UserProfile, accountScope?: string | null): void {
  const key = identityKey(profile, accountScope);
  removeStorage(`${key}.name`);
  removeStorage(`${key}.avatar`);
  if (cached.key === key) {
    cached = { key: "", name: "", avatar: "" };
    notify();
  }
}

export function saveName(name: string | null, key: string): void {
  const cleaned = name?.trim() || null;
  if (cleaned) writeStorage(`${key}.name`, cleaned);
  else removeStorage(`${key}.name`);
  if (cached.key === key || !cached.key) {
    cached = { ...cached, key, name: cleaned ?? "" };
    notify();
  }
}

export function saveAvatar(photo: string | null, key: string): void {
  if (photo) writeStorage(`${key}.avatar`, photo);
  else removeStorage(`${key}.avatar`);
  if (cached.key === key || !cached.key) {
    cached = { ...cached, key, avatar: photo ?? "" };
    notify();
  }
}

export async function fileToAvatarDataUrl(file: File): Promise<string> {
  if (file.size > PHOTO_LIMIT) {
    throw new Error("图片过大，请选择 768 KB 以内的图片");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  const format = head.startsWith("\x89PNG\r\n\x1a\n")
    ? "png"
    : head.startsWith("\xff\xd8\xff")
      ? "jpeg"
      : /^GIF8[79]a/.test(head)
        ? "gif"
        : head.startsWith("RIFF") && head.slice(8) === "WEBP"
          ? "webp"
          : "";
  if (!format) {
    throw new Error("请选择 JPG、PNG、WebP 或 GIF 图片");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 4096) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
  }
  return `data:image/${format};base64,${btoa(binary)}`;
}
