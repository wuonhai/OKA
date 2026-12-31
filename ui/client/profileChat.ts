import { signal } from "nsh";
import type { ChatMessage } from "../protocol/types";
import { avatarData, PhotoError, saveAvatar, saveName } from "./identity";
import { parseGoalEdit, parseGoalRequest, parseGoalPrompt } from "./goals";

type Field = "avatar" | "name";
type Request = { field: Field; value?: string | null } | { field: "cancel" };
const namePrompt = "想改成什么名字？直接告诉我新名字，或回复“跟随账号”。";
const photoPrompt = "请用输入框旁的“＋”选一张图片发给我，或回复“恢复默认头像”。图片只保存在本机。";
const restoreName = /^(?:恢复)?(?:跟随账号(?:名|名称)?|账号(?:名|名称)|默认(?:名字|名称|昵称))$/;
const restoreAvatar = /^(?:恢复|重置为?)?默认(?:头像|虚拟形象)?$/;
const cancel = /^(?:先|暂时)?(?:(?:取消|撤[销回])(?:这次|刚才|上次)?的?(?:修改|更换|改名)?|算了|算啦|(?:不(?:用|要|想|需要)?|别)再?(?:改|换|弄|设置|修改|更换|改名)?|保持原样|停止)[了啦]?[吧哈]?$/;
const changeSetting = /^(?:把|将)?(?:[你我]的?|助手的?)?(名字|名称|昵称|显示名称|头像|虚拟形象)\s*(?:[修更]?改[成为]|换成|设为|设置为)\s*[：:]?\s*([\s\S]*)$/;
const renameSetting = /^(?:改名(?:为|叫|成)|以后叫我|你以后(?:就)?叫|以后你(?:就)?叫|以后(?:就)?叫你)\s*[：:]?\s*([\s\S]*)$/;
const stripPrefix = (line: string) => line.replace(/^(?:请)?(?:帮我|给我|我想(?:要)?|我要)?\s*/, "");

// Intent is broader than permission to change the profile. Retain privacy
// even if an edited prompt becomes a question or contains a newline.
export function profileIntent(text: string, withFile = false): Field | undefined {
  const command = stripPrefix(text.trim());
  const field = command.match(changeSetting)?.[1];
  if (field) return field === "头像" || field === "虚拟形象" ? "avatar" : "name";
  if (renameSetting.test(command)) return "name";
  if (withFile && /(?:改|换|设|用|当).*(?:头像|虚拟形象)|(?:头像|虚拟形象).*(?:改|换|设)/.test(command)) return "avatar";
}

// A request to do something else ends the local follow-up. An ambiguous
// answer to a private question stays on this device, including emoji.
export function isProfileAnswer(text: string) {
  const line = text.trim();
  if (!line || Array.from(line).length > 32) return false;
  if (/[？?\r\n]|(?:吗|么|呢|好不好|怎么样|如何)$/.test(line)) return false;
  if (/^(?:你好|您好|嗨|哈喽|hello|hi|hey|谢谢|感谢|嗯|好的?|是的|可以|没问题|ok)(?:$|[\s,.!?;:，。！？；：~～啊呀呢吗吧啦])/i.test(line)) return false;
  if (/^(?:请|帮我|给我|我想|我要|今天|明天|每天|每周|查询|提醒|创建|添加|删除|把|将|不要|取消|不用|打开|发送|生成|分析|翻译|总结|安排|设置|介绍)|怎么|什么|如何|是否|能否|是谁|多少|哪里/.test(line)) return false;
  return !parseGoalEdit(line) && !parseGoalRequest(line) && !parseGoalPrompt(line);
}

// Only accept instructions aimed at this profile. In particular, "把目标…
// 改名为" and questions about a name must remain normal chat messages.
export function profileRequest(text: string, pending?: Field): Request | undefined {
  const line = text.trim().replace(/[。！!]+$/, "").trim();
  const command = stripPrefix(line);
  if (pending) {
    const subject = pending === "name" ? /(?:显示)?(?:名字|昵称|名称)/ : /(?:头像|虚拟形象)/;
    if (cancel.test(command.replace(subject, "").replace(/[？?]+$/, ""))) return { field: "cancel" };
  }
  if (/^(?:恢复跟随账号(?:名称|名)?|恢复默认(?:名字|名称|昵称)|让名称跟随账号)$/.test(command))
    return { field: "name", value: null };
  if (/^(?:恢复默认|重置)(?:头像|虚拟形象)$/.test(command))
    return { field: "avatar", value: null };
  if (/[？?\r\n]|(?:吗|么|呢|好不好|怎么样|如何)$/.test(line)) return;
  const change = command.match(changeSetting);
  const rename = command.match(renameSetting);
  if (change || rename) {
    const field = change && /^(头像|虚拟形象)$/.test(change[1]) ? "avatar" : "name";
    const value = change?.[2] ?? rename?.[1] ?? "";
    if (/^(?:什么|哪个|怎么|如何|是否|不要|不用)/.test(value)) return;
    return cancel.test(value) ? { field: "cancel" } : { field, value: value || undefined };
  }
  if (/^(?:改名|(?:给你|给助手)?(?:更改|更换|切换|修改|改|换|设置)(?:一个|个)?(?:[你我]的?|助手的?)?新?(?:名字|名称|昵称|显示名称))$/.test(command))
    return { field: "name" };
  if (/^(?:(?:更换|更改|修改|设置|切换|换(?:一个|个)?)(?:[你我]的?|助手的?)?(?:头像|虚拟形象)|(?:把|将|用)?这张(?:图|图片|照片)?(?:用作|做|作为|设为|设置为|当)(?:[你我]的?)?(?:头像|虚拟形象))$/.test(command))
    return { field: "avatar" };
  if (pending === "avatar") {
    if (restoreAvatar.test(command)) return { field: "avatar", value: null };
    if (/^(?:就)?(?:用|选)?这张(?:图|图片|照片)?吧?$/.test(command)) return { field: "avatar" };
  }
  if (pending === "name" && isProfileAnswer(line)) {
    if (restoreName.test(command)) return { field: "name", value: null };
    // A short answer is a name only in response to our own name question.
    const value = line.replace(/^(?:我的名字叫|就叫|叫我|改成|改为|叫)\s*/, "").replace(/^[「“『"](.+)[」”』"]$/, "$1");
    if (/^[\p{L}\p{N}\p{M}\p{S}\u200d· ._'-]+$/u.test(value)) return { field: "name", value };
  }
}

export async function applyProfileRequest(request: Request, files: File[], account: string) {
  if (request.field === "cancel") return { reply: "好的，这次不修改。" };
  if (files.length && (request.field !== "avatar" || files.length !== 1))
    throw new PhotoError("请只附一张头像图片，或先移除附件。");
  if (request.field === "name") {
    if (request.value === undefined) return { reply: namePrompt, next: request.field };
    const name = request.value?.trim().replace(/^[「“『"](.+)[」”』"]$/, "$1").trim();
    if (request.value === null || (name && restoreName.test(name))) {
      await saveName(null, account);
      return { reply: "名称已恢复跟随账号。" };
    }
    if (!name || Array.from(name).length > 32 || /[\u0000-\u001f]/.test(name))
      return { reply: "名字需要 1 到 32 个字，请再告诉我一次。", next: request.field };
    await saveName(name, account);
    return { reply: "本机的显示名称已改为「" + name + "」。" };
  }
  if (request.value === null || (request.value && restoreAvatar.test(request.value))) {
    if (files.length) throw new PhotoError("恢复默认头像前，请先移除附件。");
    await saveAvatar(null, account);
    return { reply: "已恢复默认头像。" };
  }
  if (!files.length) return {
    reply: (request.value ? "当前预览不能根据描述生成图片。" : "") + photoPrompt, next: request.field,
  };
  await saveAvatar(await avatarData(files[0]), account);
  return { reply: "头像已在本机更新。" };
}

// Profile turns are local UI, even in a server-backed main chat. Keep them
// alongside their preceding message so a snapshot refresh cannot erase them.
type Turn = { after?: string; messages: ChatMessage[]; next?: Field };
export class ProfileChat {
  private readonly turns = signal(new Map<string, Turn[]>());

  // An intervening chat message or stopping the question cancels follow-up
  // mode. Do not interpret the next short message as a private name.
  waiting(key: string, last?: ChatMessage) {
    const turn = this.turns().get(key)?.at(-1);
    if (turn?.next && last?.status === "complete" && turn.messages.at(-1)?.id === last.id) return turn.next;
  }

  cancel(key: string) {
    const turns = this.turns().get(key);
    const last = turns?.at(-1);
    if (!turns || !last?.next) return;
    this.turns.update((prev) => new Map(prev).set(key, [...turns.slice(0, -1), { ...last, next: undefined }]));
  }

  append(key: string, turn: Turn) {
    this.turns.update((prev) => new Map(prev).set(key, [...(prev.get(key) ?? []), turn]));
  }

  merge(key: string, messages: ChatMessage[]) {
    const turns = this.turns().get(key);
    if (!turns?.length) return messages;
    const groups = new Map<string | undefined, ChatMessage[]>();
    for (const turn of turns) {
      const group = groups.get(turn.after) ?? [];
      group.push(...turn.messages);
      groups.set(turn.after, group);
    }
    const merged = [...(groups.get(undefined) ?? [])];
    for (const message of messages) {
      merged.push(message);
      const group = groups.get(message.id);
      if (group) merged.push(...group);
    }
    return merged;
  }

  edit(key: string, id: string, fn: (message: ChatMessage) => ChatMessage) {
    const turns = this.turns().get(key);
    if (!turns?.some((t) => t.messages.some((m) => m.id === id))) return false;
    this.turns.update((prev) => new Map(prev).set(key, turns.map((t) => ({
      ...t, messages: t.messages.map((m) => m.id === id ? fn(m) : m),
    }))));
    return true;
  }

  remove(key: string) {
    const next = new Map(this.turns());
    next.delete(key);
    this.turns.set(next);
  }
}
