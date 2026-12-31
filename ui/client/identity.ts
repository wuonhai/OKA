import { computed, effect, Image, Picker, signal, Storage } from "nsh";
import type { BootstrapResponse } from "../protocol/types";

type Profile = BootstrapResponse["profile"];
const PHOTO_LIMIT = 768 * 1024;
const local = signal({ key: "", name: "", avatar: "" });

export const profileDraft = (mode: "avatar" | "name") =>
  mode === "avatar" ? "把虚拟形象改成 " : "把你的名称改为 ";

// The current protocol exposes a user name but no account ID.
export function identityKey(profile: Profile) {
  const user = profile.userName?.trim();
  return user && user !== "你" ? "oka.identity.user." + encodeURIComponent(user) : "oka.identity.local";
}

export function accountName(profile: Profile) {
  const user = profile.userName?.trim();
  // The offline profile uses “你” as a placeholder for an unconfigured account.
  return user && user !== "你" ? user : profile.assistantName?.trim() || "oka";
}

export function displayName(profile: Profile) {
  const identity = local();
  return (identity.key === identityKey(profile) && identity.name) || accountName(profile);
}

export const followsAccount = () => !local().name;
export const avatarSource = () => local().avatar;

export function loadIdentity(profile: () => Profile) {
  const account = computed(() => identityKey(profile()));
  effect(() => {
    const key = account();
    let disposed = false;
    local.set({ key, name: "", avatar: "" });
    void Promise.all([Storage.getItem(key + ".name"), Storage.getItem(key + ".avatar")])
      .then(([name, photo]) => {
        if (disposed) return;
        const avatar = photo && /^data:image\/(png|jpeg|webp|gif);base64,/.test(photo) ? photo : "";
        local.set({ key, name: name?.trim() ?? "", avatar });
      })
      .catch(() => {}); // A browser may block storage. Keep using the account defaults.
    return () => { disposed = true; };
  });
}

async function save(field: "name" | "avatar", value: string | null, key = local().key) {
  const item = key + "." + field;
  if (value) await Storage.setItem(item, value);
  else await Storage.removeItem(item);
  local.update((current) => current.key === key ? { ...current, [field]: value ?? "" } : current);
}

export const saveName = (name: string | null, key?: string) => save("name", name?.trim() || null, key);
export const saveAvatar = (photo: string | null, key?: string) => save("avatar", photo, key);

export class PhotoError extends Error {}
const pickedImages = new WeakSet<File>();

export async function pickAvatarFile() {
  const [choice] = await Picker.pickImages({ multiple: false, maxDimension: 384, quality: 0.86 });
  if (!choice) return null;
  const { file, size } = choice;
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type) || !file.size || !size.width || !size.height) {
    throw new PhotoError("请选择 JPG、PNG、WebP 或 GIF 图片");
  }
  pickedImages.add(file);
  return file;
}

export async function pickAvatar() {
  const photo = await pickAvatarFile();
  return photo ? avatarData(photo) : null;
}

export async function avatarData(file: File) {
  // Keep the thumbnail small enough to leave the shared storage quota for chats.
  if (file.size > PHOTO_LIMIT) throw new PhotoError("图片过大，请选择小一些的照片");
  const bytes = new Uint8Array(await file.arrayBuffer());
  // A file dropped on Windows may lack a MIME type. Determine its format from
  // the bytes and verify it can be decoded before replacing the old avatar.
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  const format = head.startsWith("\x89PNG\r\n\x1a\n") ? "png"
    : head.startsWith("\xff\xd8\xff") ? "jpeg"
    : /^GIF8[79]a/.test(head) ? "gif"
    : head.startsWith("RIFF") && head.slice(8) === "WEBP" ? "webp" : "";
  if (!format) throw new PhotoError("请选择 JPG、PNG、WebP 或 GIF 图片");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 4096) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
  }
  // A temporary file URL would stop working after the app restarts.
  const url = `data:image/${format};base64,${btoa(binary)}`;
  // The system photo picker has already decoded images and checked their
  // dimensions. Dropped or pasted files still need to be checked.
  if (!pickedImages.has(file)) {
    const size = await Image.getSize(url).catch(() => null);
    if (!size?.width || !size.height) throw new PhotoError("无法读取这张照片，请换一张。");
  }
  return url;
}
