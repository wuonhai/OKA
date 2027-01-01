import type { ActivityIconName } from "../design/ActivityGlyph.tsx";
import type { ChatMessage, DecisionCard, MessageBlock, TaskSummary } from "../types/index.ts";

export type IslandPhase = "idle" | "running" | "done" | "attention";

export interface IslandStep {
  label: string;
  status: "done" | "active" | "pending";
  meta?: string;
}

export interface IslandTraceItem {
  id: string;
  kind: "thinking" | "tool" | "decision" | "task";
  tag: string;
  summary: string;
  detail?: string;
  status: "done" | "active" | "failed" | "pending";
}

export interface IslandThinkingTrace {
  messageId?: string;
  live: boolean;
  headline: string;
  compactSummary: string;
  fullThinking?: string;
  charCount: number;
  items: IslandTraceItem[];
}

export interface IslandSnapshot {
  phase: IslandPhase;
  icon: ActivityIconName;
  mobileStatus: string;
  desktopStatus: string;
  desktopWide: boolean;
  doneShort: string;
  runningTitle: string;
  runningSub: string;
  doneTitle: string;
  doneSub: string;
  stepChip?: string;
  cmdLine?: string;
  outputLine?: string;
  progress: number;
  steps: IslandStep[];
  trace: IslandThinkingTrace | null;
  decision?: DecisionCard;
  task?: TaskSummary;
  terminalOutcome?: "complete" | "error" | "stopped";
}

export interface IslandStateInput {
  assistantName: string;
  generating: boolean;
  awaitingReply: boolean;
  messages: ChatMessage[];
  tasks: TaskSummary[];
  decisions: DecisionCard[];
  activeModelId?: string | null;
  activeGoalsCount?: number;
  inboxCount?: number;
}

const TOOL_ACTIVITY_RULES: Array<{
  pattern: RegExp;
  icon: ActivityIconName;
  mobileStatus: string;
  doneShort: string;
}> = [
  { pattern: /cargo|test|bash|shell|exec|cmd|run|终端|构建|命令/i, icon: "terminal", mobileStatus: "执行中", doneShort: "执行已完成" },
  { pattern: /search|grep|find|bm25|检索|查找|搜索/i, icon: "search", mobileStatus: "检索中", doneShort: "检索已完成" },
  { pattern: /browse|http|fetch|url|网页/i, icon: "web_browse", mobileStatus: "浏览中", doneShort: "浏览已完成" },
  { pattern: /goal|todo|schedule|目标|计划|待办|日程/i, icon: "checklist", mobileStatus: "整理中", doneShort: "目标已整理" },
  { pattern: /edit|write|patch|docx|xlsx|pdf|file|文档|表格/i, icon: "edit_doc", mobileStatus: "编辑中", doneShort: "编辑已完成" },
  { pattern: /memory|recall|reflect|记忆|反思/i, icon: "memory", mobileStatus: "回忆中", doneShort: "记忆已更新" },
  { pattern: /compact|compress|压缩/i, icon: "compress", mobileStatus: "压缩中", doneShort: "上下文已压缩" },
  { pattern: /swarm|parallel|并行|协作/i, icon: "swarm", mobileStatus: "协作中", doneShort: "协作已完成" },
  { pattern: /mcp|connector|plugin|插件|连接/i, icon: "link_mcp", mobileStatus: "连接中", doneShort: "插件已响应" },
  { pattern: /think|reason|推理|推演/i, icon: "thinking", mobileStatus: "思考中", doneShort: "推演已完成" },
  { pattern: /code|refactor|代码|重构/i, icon: "code_diff", mobileStatus: "重构中", doneShort: "重构已完成" },
  { pattern: /bug|fix|debug|排查|修复/i, icon: "bug_fix", mobileStatus: "排查中", doneShort: "修复已完成" },
  { pattern: /git|commit|pr|版本/i, icon: "git_branch", mobileStatus: "提交中", doneShort: "提交已完成" },
  { pattern: /deploy|release|build|打包|发布/i, icon: "deploy", mobileStatus: "发布中", doneShort: "构建已完成" },
  { pattern: /translate|翻译/i, icon: "translate", mobileStatus: "翻译中", doneShort: "翻译已完成" },
  { pattern: /image|vision|图片|视觉/i, icon: "image_gen", mobileStatus: "识图中", doneShort: "分析已完成" },
];

const ICON_TAGS: Partial<Record<ActivityIconName, string>> = {
  search: "搜索",
  web_browse: "浏览",
  terminal: "执行",
  edit_doc: "编辑",
  memory: "回忆",
  checklist: "目标",
  thinking: "思考",
  code_diff: "重构",
  bug_fix: "排查",
  git_branch: "提交",
  deploy: "发布",
  compress: "压缩",
  swarm: "协作",
  link_mcp: "插件",
  translate: "翻译",
  image_gen: "视觉",
  shield: "审批",
  qr_scan: "扫码",
  steer: "定向",
  choices: "选择",
};

export function tagForIcon(icon: ActivityIconName): string {
  return ICON_TAGS[icon] ?? "操作";
}

export function extractThinkingSnippet(raw: string, live: boolean): string {
  const lines = raw
    .split(/\r?\n+/)
    .map((line) => line.replace(/^[\s>#*\-•`]+/, "").replace(/[`*]+/g, "").trim())
    .filter((line) => line.length > 0);
  if (!lines.length) return "";
  let chosen = live ? lines[lines.length - 1] : lines.find((l) => Array.from(l).length > 3) ?? lines[0];
  const chars = Array.from(chosen);
  if (chars.length > 48) chosen = `${chars.slice(0, 48).join("")}…`;
  return chosen;
}

const COMPACT_TOOL_LABELS: Record<string, string> = {
  web_search: "web search",
  deepseek_web_search: "web search",
  tavily_search: "web search",
  google_search: "web search",
  bing_search: "web search",
  read_url: "读取网页",
  deepseek_read_url: "读取网页",
  web_fetch: "读取网页",
  fetch_url: "读取网页",
  browse: "读取网页",
  bash: "执行 bash",
  shell: "执行 bash",
  powershell: "执行 bash",
  sh: "执行 bash",
  zsh: "执行 bash",
  terminal: "执行 bash",
  exec: "执行命令",
  run_command: "执行命令",
  command: "执行命令",
  cmd: "执行命令",
  python: "执行代码",
  node: "执行代码",
  eval: "执行代码",
  read_file: "读取文件",
  view_file: "读取文件",
  cat: "读取文件",
  write_file: "编辑文件",
  edit_file: "编辑文件",
  patch_file: "编辑文件",
  apply_patch: "编辑文件",
  list_dir: "扫描目录",
  list_files: "扫描目录",
  find_files: "扫描目录",
  glob: "扫描目录",
  folder_scan: "扫描目录",
  grep: "检索资料",
  ripgrep: "检索资料",
  search_code: "检索资料",
  kb_search: "检索资料",
  search: "检索资料",
  memory_search: "检索记忆",
  recall: "检索记忆",
  memory_read: "检索记忆",
  memory_write: "记录记忆",
  save_memory: "记录记忆",
  manage_schedule: "日程计划",
  schedule: "日程计划",
  manage_todo: "整理目标",
  goal: "整理目标",
  translate: "翻译内容",
  image_gen: "图像分析",
  vision: "图像分析",
};

export function stripToolNoise(text: string): string {
  return String(text ?? "")
    .replace(/\s*\((?:call|tc|toolu|fc|tool)[^)]*\)\s*/gi, " ")
    .replace(/\s*\{[\s\S]*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("").trimEnd()}…` : text;
}

export function formatCompactToolLabel(toolName: string, rawLabel?: string): string {
  const cleanedTool = stripToolNoise(toolName || rawLabel || "");
  const key = cleanedTool.toLowerCase().replace(/[\s-]+/g, "_");
  if (key && Object.hasOwn(COMPACT_TOOL_LABELS, key)) {
    return COMPACT_TOOL_LABELS[key];
  }
  const readable = cleanedTool.replace(/[_-]+/g, " ").trim();
  if (!readable) return "执行工具";
  return `执行 ${truncateChars(readable, 10)}`;
}

function formatTraceToolSummary(toolName: string, rawLabel?: string, rawDetail?: string): string {
  const safeTool = String(toolName ?? "");
  const cleanedLabel = stripToolNoise(rawLabel || "");
  const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[\s_-]+/g, "");
  const baseLabel = formatCompactToolLabel(safeTool, rawLabel);
  if (cleanedLabel && norm(cleanedLabel) !== norm(safeTool) && norm(cleanedLabel) !== norm(baseLabel)) {
    return truncateChars(cleanedLabel, 28);
  }
  const detailText = (rawDetail || "").trim();
  if (detailText.startsWith("{")) {
    try {
      const parsed = JSON.parse(detailText) as Record<string, unknown>;
      for (const k of ["query", "command", "path", "title", "url"]) {
        const val = parsed[k];
        if (typeof val === "string" && val.trim()) {
          return truncateChars(`${baseLabel} · ${val.replace(/\s+/g, " ").trim()}`, 32);
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return baseLabel;
}

export function inferActivityForTool(text: string): {
  icon: ActivityIconName;
  mobileStatus: string;
  doneShort: string;
} {
  const value = String(text ?? "").trim();
  for (const rule of TOOL_ACTIVITY_RULES) {
    if (rule.pattern.test(value)) {
      return { icon: rule.icon, mobileStatus: rule.mobileStatus, doneShort: rule.doneShort };
    }
  }
  return { icon: "terminal", mobileStatus: "执行中", doneShort: "任务已完成" };
}

function decisionMeta(decision: DecisionCard) {
  switch (decision.kind) {
    case "qr_takeover":
      return { icon: "qr_scan" as const, mobileStatus: "待扫码", desktopStatus: "等待扫码接管", doneShort: "扫码已完成" };
    case "approval":
      return { icon: "shield" as const, mobileStatus: "待审批", desktopStatus: "等待权限确认", doneShort: "审批已完成" };
    case "needs_review":
      return { icon: "alert" as const, mobileStatus: "待核实", desktopStatus: "中断后等待核实", doneShort: "已核实结果" };
    case "disambiguation":
      return { icon: "steer" as const, mobileStatus: "待选择", desktopStatus: "等待确认任务归属", doneShort: "已确认归属" };
    default:
      return { icon: "choices" as const, mobileStatus: "待确认", desktopStatus: "等待你的选择", doneShort: "已收到选择" };
  }
}

function findRunningToolBlock(messages: ChatMessage[]): Extract<MessageBlock, { type: "tool_capsule" }> | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    for (let j = msg.blocks.length - 1; j >= 0; j--) {
      const blk = msg.blocks[j];
      if (blk.type === "tool_capsule" && blk.state === "running") return blk;
    }
    if (msg.status !== "streaming") break;
  }
  return null;
}

function hasTextOutput(msg?: ChatMessage): boolean {
  return Boolean(msg?.blocks.some((b) => b.type === "text" && b.markdown.trim().length > 0));
}

function isWideDesktopLabel(text: string): boolean {
  return Array.from(text).length > 10;
}

function findLast<T>(items: T[], pred: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    if (pred(items[i])) return items[i];
  }
  return undefined;
}

function latestTerminalOutcome(messages: ChatMessage[], tasks: TaskSummary[]): "complete" | "error" | "stopped" {
  const lastAssistant = findLast(messages, (m) => m.role === "assistant");
  if (lastAssistant?.status === "error") return "error";
  if (lastAssistant?.status === "stopped") return "stopped";
  const lastTask = tasks.at(-1);
  if (lastTask?.state === "failed") return "error";
  if (lastTask?.state === "canceled") return "stopped";
  return "complete";
}

function findTargetTraceMessage(input: IslandStateInput): ChatMessage | null {
  if (input.generating) {
    for (let i = input.messages.length - 1; i >= 0; i--) {
      const msg = input.messages[i];
      if (msg.role === "assistant" && msg.status === "streaming") return msg;
    }
  }
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const msg = input.messages[i];
    if (msg.role !== "assistant") continue;
    if (msg.thinking?.trim() || msg.blocks.some((b) => b.type === "tool_capsule")) return msg;
  }
  return null;
}

export function deriveLatestTrace(input: IslandStateInput): IslandThinkingTrace | null {
  const pendingDecision = findLast(input.decisions, (d) => d.status === "pending");
  const activeTask = findLast(
    input.tasks,
    (t) => t.state === "running" || t.state === "queued" || t.state === "waiting_decision",
  );
  const targetMsg = findTargetTraceMessage(input);
  const items: IslandTraceItem[] = [];
  let runningToolTag: string | null = null;
  let toolCount = 0;

  if (pendingDecision) {
    const meta = decisionMeta(pendingDecision);
    items.push({
      id: `dec-${pendingDecision.decisionId}`,
      kind: "decision",
      tag: "决策",
      summary: pendingDecision.title || meta.desktopStatus,
      detail: pendingDecision.body || undefined,
      status: "active",
    });
  }

  const runningToolLabels = new Set<string>();
  if (targetMsg) {
    targetMsg.blocks.forEach((blk, idx) => {
      if (blk.type !== "tool_capsule") return;
      toolCount += 1;
      const toolName = blk.tool_name ?? blk.toolName ?? "";
      const toolLabel = blk.label ?? "";
      const inferred = inferActivityForTool(`${toolName} ${toolLabel}`);
      const tag = tagForIcon(inferred.icon);
      const summary = formatTraceToolSummary(toolName, toolLabel, blk.detail);
      if (blk.state === "running") {
        runningToolTag = tag;
        runningToolLabels.add(summary);
      }
      items.push({
        id: `${targetMsg.id}-tool-${idx}`,
        kind: "tool",
        tag,
        summary,
        detail: blk.detail?.trim() || toolName || toolLabel,
        status: blk.state === "running" ? "active" : blk.state === "failed" ? "failed" : "done",
      });
    });
  }

  if (activeTask) {
    const summary = stripToolNoise(activeTask.stepLabel?.trim() || activeTask.title);
    if (!runningToolLabels.has(summary)) {
      const inferred =
        activeTask.state === "waiting_decision"
          ? { icon: "shield" as const }
          : activeTask.state === "queued"
            ? { icon: "hourglass" as const }
            : inferActivityForTool(`${activeTask.stepLabel} ${activeTask.title}`);
      items.push({
        id: `task-${activeTask.taskId}`,
        kind: "task",
        tag: tagForIcon(inferred.icon),
        summary,
        detail: activeTask.title || undefined,
        status: "active",
      });
    }
  }

  const rawThinking = targetMsg?.thinking?.trim() || "";
  const isThinkingLive = Boolean(targetMsg && targetMsg.status === "streaming" && !hasTextOutput(targetMsg));
  if (rawThinking && targetMsg) {
    items.push({
      id: `${targetMsg.id}-thinking`,
      kind: "thinking",
      tag: "思考",
      summary: extractThinkingSnippet(rawThinking, isThinkingLive),
      detail: rawThinking,
      status: isThinkingLive ? "active" : "done",
    });
  }

  if (!items.length) return null;

  const live = Boolean(
    input.generating || input.awaitingReply || pendingDecision || activeTask || targetMsg?.status === "streaming",
  );

  let headline = "已完成思考";
  if (runningToolTag) headline = `正在${runningToolTag}`;
  else if (isThinkingLive) headline = "正在思考";
  else if (live) headline = "正在生成回复";
  else if (toolCount > 0 && rawThinking) headline = `已完成思考与 ${toolCount} 项操作`;
  else if (toolCount > 0) headline = `已完成 ${toolCount} 项操作`;

  const activeToolOrTask = findLast(items, (it) => it.status === "active" && it.kind !== "thinking");
  const activeItem = activeToolOrTask ?? findLast(items, (it) => it.status === "active");
  const compactSummary = (activeItem ?? items[items.length - 1]).summary;

  return {
    messageId: targetMsg?.id,
    live,
    headline,
    compactSummary,
    fullThinking: rawThinking || undefined,
    charCount: Array.from(rawThinking).length,
    items,
  };
}

export function deriveIslandSnapshot(input: IslandStateInput): IslandSnapshot {
  const modelTag = input.activeModelId?.trim() || "";
  const trace = deriveLatestTrace(input);
  const pendingDecision = [...input.decisions].reverse().find((d) => d.status === "pending");
  if (pendingDecision) {
    const meta = decisionMeta(pendingDecision);
    return {
      phase: "running",
      icon: meta.icon,
      mobileStatus: meta.mobileStatus,
      desktopStatus: meta.desktopStatus,
      desktopWide: isWideDesktopLabel(meta.desktopStatus),
      doneShort: meta.doneShort,
      runningTitle: pendingDecision.title || meta.desktopStatus,
      runningSub: pendingDecision.body || "请在下方卡片完成确认",
      doneTitle: meta.doneShort,
      doneSub: "已继续当前会话",
      stepChip: "待处理",
      cmdLine: `decision.${pendingDecision.kind}("${pendingDecision.decisionId}")`,
      outputLine: "已收到用户决策",
      progress: 0.55,
      steps: [
        { label: "暂停危险或歧义操作", status: "done" },
        { label: meta.desktopStatus, status: "active", meta: "进行中" },
        { label: "根据结果继续执行", status: "pending", meta: "等待" },
      ],
      trace,
      decision: pendingDecision,
    };
  }

  const activeTask = [...input.tasks]
    .reverse()
    .find((t) => t.state === "running" || t.state === "queued" || t.state === "waiting_decision");
  if (activeTask) {
    const inferred =
      activeTask.state === "waiting_decision"
        ? { icon: "shield" as const, mobileStatus: "待确认", doneShort: "已收到确认" }
        : activeTask.state === "queued"
          ? { icon: "hourglass" as const, mobileStatus: "排队中", doneShort: "任务已完成" }
          : inferActivityForTool(`${activeTask.stepLabel} ${activeTask.title}`);
    const desktopStatus = truncateChars(stripToolNoise(activeTask.stepLabel?.trim() || activeTask.title || inferred.mobileStatus), 18);
    return {
      phase: "running",
      icon: inferred.icon,
      mobileStatus: inferred.mobileStatus,
      desktopStatus,
      desktopWide: isWideDesktopLabel(desktopStatus),
      doneShort: inferred.doneShort,
      runningTitle: activeTask.title || desktopStatus,
      runningSub: activeTask.stepLabel || "任务执行中",
      doneTitle: inferred.doneShort,
      doneSub: activeTask.title || "点击收起查看结果",
      stepChip: activeTask.state === "queued" ? "排队" : activeTask.state === "waiting_decision" ? "待确认" : "执行中",
      progress: activeTask.progress ?? (activeTask.state === "queued" ? 0.22 : activeTask.state === "waiting_decision" ? 0.62 : 0.58),
      steps: [
        { label: "接收任务与检查状态", status: "done" },
        { label: activeTask.stepLabel || activeTask.title || "正在处理", status: "active", meta: "进行中" },
        { label: "汇总输出并更新会话", status: "pending", meta: "等待" },
      ],
      trace,
      task: activeTask,
    };
  }

  if (input.generating || input.awaitingReply) {
    const lastStreaming = findLast(input.messages, (m) => m.role === "assistant" && m.status === "streaming");
    const toolBlock = findRunningToolBlock(input.messages);
    if (toolBlock) {
      const toolName = toolBlock.tool_name ?? toolBlock.toolName ?? "";
      const toolLabel = toolBlock.label ?? "";
      const inferred = inferActivityForTool(`${toolName} ${toolLabel}`);
      const desktopStatus = formatCompactToolLabel(toolName, toolLabel);
      return {
        phase: "running",
        icon: inferred.icon,
        mobileStatus: inferred.mobileStatus,
        desktopStatus,
        desktopWide: isWideDesktopLabel(desktopStatus),
        doneShort: inferred.doneShort,
        runningTitle: `正在调用 ${formatCompactToolLabel(toolName, toolLabel)}`,
        runningSub: toolBlock.detail || modelTag || "工具执行中",
        doneTitle: inferred.doneShort,
        doneSub: desktopStatus,
        stepChip: "工具",
        progress: 0.62,
        steps: [
          { label: "解析指令与工具参数", status: "done" },
          { label: desktopStatus, status: "active", meta: "进行中" },
          { label: "整理工具返回并回复", status: "pending", meta: "等待" },
        ],
        trace,
      };
    }
    if (lastStreaming?.thinking?.trim() && !hasTextOutput(lastStreaming)) {
      return {
        phase: "running",
        icon: "thinking",
        mobileStatus: "思考中",
        desktopStatus: "正在深度思考",
        desktopWide: false,
        doneShort: "推演已完成",
        runningTitle: "正在深度思考",
        runningSub: modelTag ? `${modelTag} · 推理链生成中` : "推理链生成中",
        doneTitle: "回复已完成",
        doneSub: modelTag ? `${modelTag} · 已完成推理与输出` : "已完成推理与输出",
        stepChip: "思考",
        progress: 0.45,
        steps: [
          { label: "理解上下文与约束", status: "done" },
          { label: "深度推演候选方案", status: "active", meta: "进行中" },
          { label: "输出最终回复", status: "pending", meta: "等待" },
        ],
        trace,
      };
    }
    if (input.generating) {
      return {
        phase: "running",
        icon: "streaming",
        mobileStatus: "回复中",
        desktopStatus: "正在生成回复",
        desktopWide: false,
        doneShort: "回复已完成",
        runningTitle: "正在生成回复",
        runningSub: modelTag ? `${modelTag} · 流式输出中` : "流式输出中",
        doneTitle: "回复已完成",
        doneSub: modelTag ? `${modelTag} · 已完成本轮回复` : "已完成本轮回复",
        stepChip: "输出",
        progress: 0.72,
        steps: [
          { label: "已连接模型通道", status: "done" },
          { label: "流式生成回复内容", status: "active", meta: "进行中" },
          { label: "完成落盘与状态收敛", status: "pending", meta: "等待" },
        ],
        trace,
      };
    }
    return {
      phase: "running",
      icon: "hourglass",
      mobileStatus: "等待中",
      desktopStatus: "正在等待模型响应",
      desktopWide: false,
      doneShort: "回复已完成",
      runningTitle: "正在等待模型响应",
      runningSub: modelTag ? `${modelTag} · 请求已发出` : "请求已发出",
      doneTitle: "回复已完成",
      doneSub: modelTag ? `${modelTag} · 已完成本轮回复` : "已完成本轮回复",
      stepChip: "等待",
      progress: 0.25,
      steps: [
        { label: "整理消息与上下文", status: "done" },
        { label: "等待模型返回首段内容", status: "active", meta: "进行中" },
        { label: "流式输出并完成", status: "pending", meta: "等待" },
      ],
      trace,
    };
  }

  const goalsCount = input.activeGoalsCount ?? 0;
  const inboxCount = input.inboxCount ?? 0;
  const summaryParts = [
    modelTag ? `模型 ${modelTag}` : "等待配置或开始对话",
    goalsCount > 0 ? `${goalsCount} 项追踪目标` : "",
    inboxCount > 0 ? `${inboxCount} 条排队指令` : "",
  ].filter(Boolean);

  return {
    phase: "idle",
    icon: "switch",
    mobileStatus: "待命",
    desktopStatus: "有什么想一起做的？",
    desktopWide: false,
    doneShort: "回复已完成",
    runningTitle: input.assistantName || "oka",
    runningSub: summaryParts.join(" · "),
    doneTitle: "回复已完成",
    doneSub: summaryParts.join(" · "),
    progress: 0,
    steps: [],
    trace,
    terminalOutcome: latestTerminalOutcome(input.messages, input.tasks),
  };
}
