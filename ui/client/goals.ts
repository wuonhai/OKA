import type { Schedule, TodoItem } from "../protocol/types";

export type Goal = Schedule | TodoItem;

export const isFinished = (goal: Goal) => goal.status === "done" || goal.status === "completed";
export const goalDiscussion = (title: string) => `我们来聊聊我的目标“${title}”`;
export const subGoalDraft = (title: string) => `我想为“${title}”创建关于以下内容的子目标：`;
export const renameGoalDraft = (title: string) => `把目标“${title}”改名为`;
export const addGoalDraft = "帮我添加目标：";

export function goalDraft(category: string): string {
  return `我想设定一个${category === "其他" ? "" : category}目标，关于`;
}

const questions: Record<string, string> = {
  健康: "你最想先改善睡眠、饮食、运动，还是其他方面？",
  人际关系: "你希望和谁建立更密切的联系？",
  金融: "你想先为哪件事存钱，或改善哪一类支出？",
  职业: "接下来三个月，你最想在工作中取得什么进展？",
  兴趣: "你想开始尝试或继续练习哪项爱好？",
  效率提升: "你每天最想在哪件事上节省时间？",
  其他: "你最希望在接下来的一个月里实现什么变化？",
};

const clean = (text: string) => text.trim().replace(/[。！!]+$/, "").trim();
const nameOf = (text: string) => text.trim().replace(/^[，,:：]\s*/, "")
  .replace(/^[「『“"](.+)[」』”"]$/, "$1").trim();
const invalidName = (text: string) => !text ||
  /[?？\r\n]|^(?:请?创建一个名为|取消|算了|不要|不用|别|如何|怎么|是否|能不能|有哪些|有什么|是什么|之后|之前)|[吗呢]$/.test(text);

// Preserve earlier chat drafts while accepting requests phrased in chat.
// A question about a goal must never mutate the list.
export function parseGoalPrompt(text: string) {
  const line = clean(text);
  const category = Object.keys(questions).find((key) => line.startsWith(goalDraft(key)));
  const body = category ? line.slice(goalDraft(category).length).trim().replace(/^[：:]\s*/, "") : line;
  const named = body.match(/^(?:请)?创建一个名为\s*(?:『([^』]+)』|「([^」]+)」|“([^”]+)”|"([^"]+)")\s*的目标([，,]\s*不设提醒[，,]\s*不执行任务)?$/);
  const request = line.replace(/^请?(?:帮我|给我|为我|我想要?|我要)?\s*/, "");
  if (/^设定一个.*目标。先问我几个问题/.test(request))
    return { reply: "你想达成什么具体结果？我们可以先定一个容易开始的小步骤。", needsTitle: true };
  const create = request.match(/^(?:创建|新增|新建|添加|加|设定|设置|设立|设|定|立)(?:一个|个)?(?:目标|待办|任务)(?:叫做?|名为|是|为)?\s*(.*)$/)
    ?? request.match(/^(?:我的目标是|目标[：:])\s*(.*)$/)
    ?? request.match(/^(?:将|把)(.+?)(?:列为|设为|加入|添加为|添加到|加到)(?:我的)?目标[里中]?$/);
  if (!category && !named && !create) return;
  const title = named ? (named[1] || named[2] || named[3] || named[4]).trim() : nameOf(category ? body : create![1]);
  if (invalidName(title)) return { reply: questions[category || "其他"], needsTitle: !title };
  // The timed parser runs first. Never save a malformed reminder as an ordinary to-do.
  if (!named && /^(?:每天|每日|每个?工作日|工作日|每周|每月).*?(?:提醒|推送|通知)/.test(title))
    return { reply: "请告诉我具体的执行时间和内容，比如“每天早上八点提醒我喝水”。" };
  const passive = !!named?.[5];
  return {
    reply: passive ? `「${title}」只用于追踪进度，不设提醒，不执行任务。`
      : `关于「${title}」，你希望先完成哪一步？`,
    todo: { title, category: category || "其他", note: passive
      ? "已创建，不设提醒，不执行任务。" : "可以添加子目标，分步追踪进度。" },
  };
}

export function parseGoalEdit(text: string) {
  const line = clean(text).replace(/^请?(?:帮我|我想要?|我要)?/, "");
  const child = line.match(/^(?:给|为|在)\s*(?:目标|任务)?\s*(.+?)\s*(?:的?目标|的?任务)?(?:下面|下|里|中)?\s*(?:创建|新建|新增|添加|加)(?:一个|个)?(?:关于以下内容的)?(?:子任务|子目标)\s*(.*)$/);
  const rename = line.match(/^(?:把|将)(?:目标|任务)\s*(.+?)\s*(?:重命名为|改名为|改成|改为|改叫)\s*(.*)$/)
    ?? line.match(/^(?:把|将)(.+?)(?:这个|这项)?(?:目标|任务)\s*(?:重命名为|改名为|改成|改为|改叫)\s*(.*)$/);
  const match = child ?? rename;
  if (!match) return;
  const target = nameOf(match[1]);
  const title = nameOf(match[2]);
  if (!target || (title && invalidName(title))) return;
  return { target, title, kind: child ? "child" : "rename" };
}

// Continue only the assistant's immediately preceding question in this chat.
// A different request, attachment, or an unrelated question ends the prompt.
export function continueGoalPrompt(prompt: string, question: string, answer: string) {
  const edit = parseGoalEdit(prompt);
  const create = edit ? undefined : parseGoalPrompt(prompt);
  if (edit ? edit.title || question !== editQuestion(edit.kind, edit.target) : question !== create?.reply) return;
  const line = clean(answer).replace(/^(?:我想要?|我要)\s*/, "");
  const title = nameOf(edit?.kind === "rename" ? line.replace(/^(?:就叫|叫|改为|改成)\s*/, "") : line);
  if (invalidName(title) || /^(?:请|帮我|给我|把|将|取消|先不|改天|暂停|删除|换|你|查询|为什么|什么)|^(?:好[的吧]?|谢谢|不改了|不加了|嗯|OK)$/i.test(title)) return;
  if (edit) return (edit.kind === "rename" ? renameGoalDraft(edit.target) : subGoalDraft(edit.target)) + title;
  if (create?.needsTitle)
    return (Object.keys(questions).find((key) => prompt.startsWith(goalDraft(key))) ? prompt : addGoalDraft) + title;
  if (create?.todo && question.endsWith("你希望先完成哪一步？")) {
    const step = title.match(/^(?:第一步(?:是)?|先|(?:加|添加)(?:一个|个)?子(?:任务|目标))[：:，,]?\s*(.+)$/)?.[1];
    if (step && !invalidName(step)) return subGoalDraft(create.todo.title) + step;
  }
}

export const editQuestion = (kind: string, target: string) => kind === "rename"
  ? "想把「" + target + "」改成什么名字？"
  : "为了推进「" + target + "」，你想先完成哪一件具体的事？";

// Keep a child with its parent where possible. A completed or deleted parent
// must never hide an unfinished child. Guard against malformed parent cycles.
export function goalRows(goals: Goal[], finished: boolean) {
  const visible = goals.filter((g) => isFinished(g) === finished);
  const ids = new Set(visible.map((g) => g.id));
  const children = new Map<string, Goal[]>();
  const rows: { goal: Goal; depth: number }[] = [];
  const seen = new Set<string>();
  for (const g of visible) {
    if (!("parentId" in g) || !g.parentId || !ids.has(g.parentId)) continue;
    const group = children.get(g.parentId) ?? [];
    group.push(g);
    children.set(g.parentId, group);
  }
  const visit = (goal: Goal, depth: number) => {
    if (seen.has(goal.id)) return;
    seen.add(goal.id);
    rows.push({ goal, depth });
    for (const child of children.get(goal.id) ?? []) visit(child, depth + 1);
  };
  for (const g of visible)
    if (!("parentId" in g) || !g.parentId || !ids.has(g.parentId)) visit(g, 0);
  for (const g of visible) visit(g, 0);
  return rows;
}

export function goalSummary(goal: Goal) {
  if ("kind" in goal) {
    const prefix = { once: "", daily: "每天 ", weekdays: "工作日 ", weekly: "每", monthly: "每月 ", cron: "Cron " };
    const when = prefix[goal.kind] + goal.expression;
    return (goal.status === "paused" ? "已暂停 · " : "") + when +
      (goal.prompt === goal.title ? "" : " · " + goal.prompt);
  }
  if (goal.note) return goal.note;
  if (goal.id === "todo_1") return "在客户端和网页上逐项核对文字、间距和交互，再把窄屏下需要调整的地方列出来。";
  if (goal.id === "todo_2") return "先生成一张测试图，确认能在聊天中查看，并能从资源库重新打开。";
  return goal.category || "";
}

type GoalRequest = Pick<Schedule, "title" | "prompt" | "kind" | "expression">;

// Deliberately narrow mock grammar. A time mentioned in conversation is not an instruction.
export function parseGoalRequest(text: string): GoalRequest | undefined {
  const line = text.trim().replace(/[。！!]+$/, "");
  if (/[\r\n?？]|怎么|如何|能否|可否|是否|什么|吗|么|呢|不要|不用|取消|暂停|停止|删除|改成|改为|之前|以前|已经|曾经|过了|了$/.test(line)) return;
  const request = line.match(/^(?:请)?(?:帮我|给我|为我|我想要?|我要)?(?:(?:保存|添加|加|创建|新建|新增|设置|设定|设|安排)?(?:一个|个)?(?:定时任务|定时事件|任务|目标|提醒|计划)?[，,:：]?)?\s*(每天|每日|每个工作日|工作日|每周[一二三四五六日天]|每月(?:0?[1-9]|[12]\d|3[01])[日号])\s*/);
  if (!request) return;
  const clock = line.slice(request[0].length).match(/^(早上|上午|下午|晚上|中午|凌晨)?\s*(\d{1,2}|十[一二]?|[一二两三四五六七八九])(?:[:：]([0-5]\d)|[点时](半|[0-5]?\d分?)?)\s*[，,]?\s*(.+)$/);
  if (!clock) return;
  const [, period, raw, minute, part, prompt] = clock;
  const hours = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"];
  let hour = /^\d+$/.test(raw) ? Number(raw) : hours.indexOf(raw === "两" ? "二" : raw);
  const mins = minute ? Number(minute) : part === "半" ? 30 : Number(part?.replace("分", "") || "0");
  if (hour > 23 || mins > 59 || (period && (hour < 1 || hour > 12))) return;
  if (period === "中午" && hour !== 12) return;
  if (period === "下午" || period === "晚上") hour = hour % 12 + 12;
  else if (period === "凌晨" && hour === 12) hour = 0;
  if (!/^(?:请)?(?:帮我|给我|为我|自动|定时)?(?:提醒|发送|发|推送|整理|汇总|总结|生成|检查|统计|记录|收集|查找|播报|通知|报告|复盘|执行).+/.test(prompt)) return;
  if (/每天|每周|每月|工作日|\d[:：点时]|的(?:事|目标|提醒|任务|计划)$/.test(prompt)) return;
  const repeat = request[1];
  const kind = repeat.startsWith("每周") ? "weekly" : repeat.startsWith("每月") ? "monthly"
    : repeat.endsWith("工作日") ? "weekdays" : "daily";
  const day = kind === "weekly" ? repeat.slice(1).replace("天", "日") + " "
    : kind === "monthly" ? repeat.slice(2, -1) + "日 " : "";
  const expression = day + String(hour).padStart(2, "0") + ":" + String(mins).padStart(2, "0");
  return { title: prompt.length > 26 ? prompt.slice(0, 25) + "…" : prompt, prompt, kind, expression };
}
