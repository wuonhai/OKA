import type { ChatMessage } from "../types/index.ts";
import { fileToAvatarDataUrl, saveAvatar, saveName } from "./identity.ts";

type Field = "avatar" | "name";
type ProfileReq = { field: Field; value?: string | null } | { field: "cancel" };

const restoreName = /^(?:恢复)?(?:跟随账号(?:名|名称)?|账号(?:名|名称)|默认(?:名字|名称|昵称))$/;
const restoreAvatar = /^(?:恢复|重置为?)?默认(?:头像|虚拟形象)?$/;
const cancelRe = /^(?:先|暂时)?(?:(?:取消|撤[销回])(?:这次|刚才|上次)?的?(?:修改|更换|改名)?|算了|算啦|(?:不(?:用|要|想|需要)?|别)再?(?:改|换|弄|设置|修改|更换|改名)?|保持原样|停止)[了啦]?[吧哈]?$/;
const changeRe = /^(?:把|将)?(?:[你我]的?|助手的?)?(名字|名称|昵称|显示名称|头像|虚拟形象)\s*(?:[修更]?改[成为]|换成|设为|设置为)\s*[：:]?\s*([\s\S]*)$/;
const renameRe = /^(?:改名(?:为|叫|成)|以后叫我|你以后(?:就)?叫|以后你(?:就)?叫|以后(?:就)?叫你)\s*[：:]?\s*([\s\S]*)$/;
const stripPrefix = (line: string) => line.replace(/^(?:请)?(?:帮我|给我|我想(?:要)?|我要)?\s*/, "");

export function profileRequest(text: string, pending?: Field): ProfileReq | undefined {
  const line = text.trim().replace(/[。！!]+$/, "").trim();
  const cmd = stripPrefix(line);
  if (pending) {
    const subject = pending === "name" ? /(?:显示)?(?:名字|昵称|名称)/ : /(?:头像|虚拟形象)/;
    if (cancelRe.test(cmd.replace(subject, "").replace(/[？?]+$/, ""))) return { field: "cancel" };
  }
  if (/^(?:恢复跟随账号(?:名称|名)?|恢复默认(?:名字|名称|昵称)|让名称跟随账号)$/.test(cmd)) {
    return { field: "name", value: null };
  }
  if (/^(?:恢复默认|重置)(?:头像|虚拟形象)$/.test(cmd)) {
    return { field: "avatar", value: null };
  }
  if (/[？?\r\n]|(?:吗|么|呢|好不好|怎么样|如何)$/.test(line)) return undefined;
  const change = cmd.match(changeRe);
  const rename = cmd.match(renameRe);
  if (change || rename) {
    const field: Field = change && /^(头像|虚拟形象)$/.test(change[1]) ? "avatar" : "name";
    const value = (change?.[2] ?? rename?.[1] ?? "").trim();
    if (/^(?:什么|哪个|怎么|如何|是否|不要|不用)/.test(value)) return undefined;
    return cancelRe.test(value) ? { field: "cancel" } : { field, value: value || undefined };
  }
  if (pending === "name" && Array.from(line).length <= 32 && !/^(?:你好|hi|hello|请|帮我|怎么|什么)/i.test(line)) {
    if (restoreName.test(cmd)) return { field: "name", value: null };
    const value = line.replace(/^(?:我的名字叫|就叫|叫我|改成|改为|叫)\s*/, "").replace(/^[「“『"](.+)[」”』"]$/, "$1").trim();
    if (value && /^[\p{L}\p{N}\p{M}\p{S}\u200d· ._'-]+$/u.test(value)) return { field: "name", value };
  }
  if (pending === "avatar" && restoreAvatar.test(cmd)) {
    return { field: "avatar", value: null };
  }
  return undefined;
}

export async function applyProfileRequest(
  req: ProfileReq,
  files: File[],
  accountKey: string,
): Promise<{ reply: string; next?: Field; assistantName?: string | null }> {
  if (req.field === "cancel") return { reply: "好的，这次不修改。" };
  if (files.length && (req.field !== "avatar" || files.length !== 1)) {
    throw new Error("请只附一张头像图片，或先移除多余附件。");
  }
  if (req.field === "name") {
    if (req.value === undefined) {
      return { reply: "想改成什么名字？直接告诉我新名字，或回复“跟随账号”。", next: "name" };
    }
    const cleaned = req.value?.trim().replace(/^[「“『"](.+)[」”』"]$/, "$1").trim();
    if (req.value === null || (cleaned && restoreName.test(cleaned))) {
      saveName(null, accountKey);
      return { reply: "名称已恢复跟随账号。", assistantName: null };
    }
    if (!cleaned || Array.from(cleaned).length > 32) {
      return { reply: "名字需要 1 到 32 个字，请再告诉我一次。", next: "name" };
    }
    saveName(cleaned, accountKey);
    return { reply: `本机的显示名称已改为「${cleaned}」。`, assistantName: cleaned };
  }
  if (req.value === null || (req.value && restoreAvatar.test(req.value))) {
    saveAvatar(null, accountKey);
    return { reply: "已恢复默认头像。" };
  }
  if (!files.length) {
    return { reply: "请用输入框旁的“＋”选一张图片发给我，或回复“恢复默认头像”。", next: "avatar" };
  }
  saveAvatar(await fileToAvatarDataUrl(files[0]), accountKey);
  return { reply: "头像已在本机更新。" };
}

export type ProfileTurn = { after?: string; messages: ChatMessage[]; next?: Field };

export class ProfileChatBuffer {
  private readonly turns = new Map<string, ProfileTurn[]>();

  waiting(key: string, last?: ChatMessage): Field | undefined {
    const turn = this.turns.get(key)?.at(-1);
    if (turn?.next && last?.status === "complete" && turn.messages.at(-1)?.id === last.id) {
      return turn.next;
    }
    return undefined;
  }

  cancel(key: string): void {
    const list = this.turns.get(key);
    const last = list?.at(-1);
    if (!list || !last?.next) return;
    this.turns.set(key, [...list.slice(0, -1), { ...last, next: undefined }]);
  }

  append(key: string, turn: ProfileTurn): void {
    const list = this.turns.get(key) ?? [];
    this.turns.set(key, [...list, turn]);
  }

  merge(key: string, messages: ChatMessage[]): ChatMessage[] {
    const list = this.turns.get(key);
    if (!list?.length) return messages;
    const grouped = new Map<string | undefined, ChatMessage[]>();
    for (const turn of list) {
      const bucket = grouped.get(turn.after) ?? [];
      bucket.push(...turn.messages);
      grouped.set(turn.after, bucket);
    }
    const merged = [...(grouped.get(undefined) ?? [])];
    for (const m of messages) {
      merged.push(m);
      const extra = grouped.get(m.id);
      if (extra) merged.push(...extra);
    }
    return merged;
  }

  remove(key: string): void {
    this.turns.delete(key);
  }

  clear(): void {
    this.turns.clear();
  }
}
