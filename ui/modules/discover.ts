import { signal, Storage } from "nsh";
import type { OkaStore } from "../client/okaClient";
import type { IconName } from "../design/icons";
import type { Artifact, ContextRef } from "../protocol/types";

export type DiscoverProps = {
  compact?: boolean;
  page: "feed" | "ideas" | "goals";
  store: OkaStore;
  onDiscuss: (text: string, contextRef?: ContextRef) => void;
  onOpenArtifact: (artifact: Artifact) => void;
  onSchedules: () => void;
};

// Keep the user's choices on this device. Never write the demo defaults on mount.
export function localList<T>(store: OkaStore, key: string, initial: T[] = []) {
  const items = signal<T[]>(initial);
  let changed = false;
  void Storage.getItem("oka.discover." + key).then((raw) => {
    if (!raw || changed) return;
    const saved = JSON.parse(raw);
    if (Array.isArray(saved)) items.set(saved);
  }).catch(() => store.showToast("无法读取本地记录"));
  return {
    items,
    set(next: T[]) {
      changed = true;
      items.set(next);
      void Storage.setItem("oka.discover." + key, JSON.stringify(next))
        .catch(() => store.showToast("本次修改未能保存到设备"));
    },
  };
}

export function localFlags(store: OkaStore, key: string) {
  const list = localList<string>(store, key);
  const has = (id: string) => list.items().includes(id);
  return {
    has,
    toggle: (id: string) => list.set(
      has(id) ? list.items().filter((item) => item !== id) : [...list.items(), id],
    ),
    restore: (ids: string[]) => list.set(list.items().filter((item) => !ids.includes(item))),
  };
}

export type Story = {
  id: string;
  title: string;
  summary: string;
  icon: IconName;
  time?: number;
  files?: Artifact[];
};

// A report and its spreadsheet are one update, with both outputs still accessible.
export function stories(store: OkaStore) {
  const sources = new Map<string, Artifact[]>();
  for (const file of store.artifacts()) {
    const key = file.taskId || file.id;
    if (!sources.has(key)) sources.set(key, []);
    sources.get(key)!.push(file);
  }
  const updates: Story[] = [];
  for (const [id, files] of sources) {
    const first = files[0];
    const report = id === "task_seed_report";
    const notes = id === "task_seed_notes";
    updates.push({
      id, files,
      time: Math.max(...files.map((f) => f.createdAt)),
      title: report ? "第四季度自然流量转化率提升了 18.4%" :
        notes ? "周一的产品评审有了行动清单" : first.taskTitle || first.title,
      summary: report
        ? "自然搜索的获客成本最低，每人 12.40 元，转化率达到 6.8%。我把三个渠道的成本、转化率和投入回报比放在了一起，方便你安排下季度的预算。"
        : notes
          ? "我把会上需要跟进的事项整理成了一份文档。下次开会前，可以先确认每一项由谁负责，再把还没定下来的问题留给大家讨论。"
          : "已整理到资源库。点击下方文件即可查看。",
      icon: report ? "table" : notes ? "checkSquare" : "grid",
    });
  }
  for (const schedule of store.schedules()) {
    if (schedule.status !== "active") continue;
    updates.push({
      id: "schedule-" + schedule.id, title: schedule.title,
      summary: schedule.expression + " · " + schedule.prompt, icon: "calendar",
    });
  }
  return updates.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
}

export function relativeTime(when: number): string {
  const minutes = Math.floor((Date.now() - when) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + "分钟前";
  if (minutes < 1440) return Math.floor(minutes / 60) + "小时前";
  return Math.floor(minutes / 1440) + "天前";
}

export type Idea = {
  icon: IconName;
  title: string;
  summary: string;
  prompt: string;
};

export const ideas: { group: string; items: Idea[] }[] = [
  {
    group: "",
    items: [
      {
        icon: "table", title: "下季度的预算，换个分法试试",
        summary: "自然搜索的转化率最高，但未必能带来足够的流量。我可以用上季度的明细，算算三种投放组合各能带来多少新客户。",
        prompt: "根据 Q4 渠道成本与转化明细，做一份下季度预算分配表。先问我总预算和获客目标，再比较三种方案。",
      },
      {
        icon: "calendar", title: "用五分钟准备好下次产品评审",
        summary: "把上次没定下来的问题和本周的进展放在一起，开会时就能从需要做决定的地方聊起。",
        prompt: "帮我读一下产品评审行动清单，把已经有进展的事和需要当场讨论的事分开，写一份简短议程。",
      },
      {
        icon: "grid", title: "把喜欢的照片做成一套明信片",
        summary: "你选几张照片，我来试试不同的裁切和排版，再为每张照片配一句话。",
        prompt: "我想做一套旅行明信片。先问我想寄给谁，再帮我构思图片和背面文字的排版。",
      },
      {
        icon: "people", title: "一起安排一趟周末短途旅行",
        summary: "告诉我从哪里出发、几个人去，我会把车程、吃饭和休息的时间都算进去。",
        prompt: "帮我安排一次两天一夜的周末旅行。先确认出发地点、人数和预算，再列出两条路线。",
      },
    ],
  },
  {
    group: "效率提升",
    items: [
      {
        icon: "checkSquare", title: "把今天最重要的三件事挑出来",
        summary: "按截止时间和影响范围排好顺序，把需要别人帮忙的事情提前说清楚。",
        prompt: "请结合我的待办和日程，选出今天最重要的三件事，为每件事写一个可以立刻开始的步骤。",
      },
      {
        icon: "radio", title: "让服务告警更安静些",
        summary: "我可以对照现有的监听条件，找出哪些通知适合合并，哪些需要马上处理。先把建议列出来，等你决定。",
        prompt: "帮我检查当前的监听条件，整理出适合合并和需要立即保留的告警，先不要修改配置。",
      },
      {
        icon: "feed", title: "周五下班前，给这周的工作留一份记录",
        summary: "从报告、会议笔记和任务进展里提炼成果，再挑出下周一最值得继续的事。",
        prompt: "把我这周的成果整理成一份周报，按完成的事项、待确认的问题和下周计划分组。",
      },
      {
        icon: "bulb", title: "把一个复杂的主题讲给第一次听的人",
        summary: "从一个日常例子开始，拆成三步，再留一个小问题检验听众有没有听懂。",
        prompt: "帮我把一个复杂概念改写成三分钟的小分享，先问我主题和听众是谁。",
      },
    ],
  },
  {
    group: "购物",
    items: [
      {
        icon: "laptop", title: "换电脑之前，先看看现在的瓶颈在哪",
        summary: "从日常用的软件和最常遇到的卡顿入手，比较升级配件和更换整机的费用。",
        prompt: "帮我比较升级和换整机的成本，先问我当前电脑的配置、预算和主要用途。",
      },
      {
        icon: "dollar", title: "算一算订阅服务一年花了多少钱",
        summary: "把月付和年付放到同一张表里，标出下次续费日和功能重复的服务。",
        prompt: "请给我一份订阅清单模板，帮我比较每项订阅的年度成本、使用频率和续费时间。",
      },
    ],
  },
];
