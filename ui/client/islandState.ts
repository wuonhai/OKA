import type { ActivityIconName } from "../design/ActivityGlyph";
import type { ChatMessage, DecisionCard, MessageBlock, TaskSummary } from "../protocol/types";

export type IslandPhase = "idle" | "running" | "done" | "attention";

export interface IslandStep {
  label: string;
  status: "done" | "active" | "pending";
  meta?: string;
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
  { pattern: /mcp|plugin|插件|连接/i, icon: "link_mcp", mobileStatus: "连接中", doneShort: "插件已响应" },
  { pattern: /think|reason|推理|推演/i, icon: "thinking", mobileStatus: "思考中", doneShort: "推演已完成" },
  { pattern: /code|refactor|代码|重构/i, icon: "code_diff", mobileStatus: "重构中", doneShort: "重构已完成" },
  { pattern: /bug|fix|debug|排查|修复/i, icon: "bug_fix", mobileStatus: "排查中", doneShort: "修复已完成" },
  { pattern: /git|commit|pr|版本/i, icon: "git_branch", mobileStatus: "提交中", doneShort: "提交已完成" },
  { pattern: /deploy|release|build|打包|发布/i, icon: "deploy", mobileStatus: "发布中", doneShort: "构建已完成" },
  { pattern: /translate|翻译/i, icon: "translate", mobileStatus: "翻译中", doneShort: "翻译已完成" },
  { pattern: /image|vision|图片|视觉/i, icon: "image_gen", mobileStatus: "识图中", doneShort: "分析已完成" },
];

export function inferActivityForTool(text: string): {
  icon: ActivityIconName;
  mobileStatus: string;
  doneShort: string;
} {
  const value = text.trim();
  for (const rule of TOOL_ACTIVITY_RULES) {
    if (rule.pattern.test(value)) {
      return {
        icon: rule.icon,
        mobileStatus: rule.mobileStatus,
        doneShort: rule.doneShort,
      };
    }
  }
  return { icon: "terminal", mobileStatus: "执行中", doneShort: "任务已完成" };
}

function decisionMeta(decision: DecisionCard): {
  icon: ActivityIconName;
  mobileStatus: string;
  desktopStatus: string;
  doneShort: string;
} {
  switch (decision.kind) {
    case "qr_takeover":
      return { icon: "qr_scan", mobileStatus: "待扫码", desktopStatus: "等待扫码接管", doneShort: "扫码已完成" };
    case "approval":
      return { icon: "shield", mobileStatus: "待审批", desktopStatus: "等待权限确认", doneShort: "审批已完成" };
    case "needs_review":
      return { icon: "alert", mobileStatus: "待核实", desktopStatus: "中断后等待核实", doneShort: "已核实结果" };
    case "disambiguation":
      return { icon: "steer", mobileStatus: "待选择", desktopStatus: "等待确认任务归属", doneShort: "已确认归属" };
    default:
      return { icon: "choices", mobileStatus: "待确认", desktopStatus: "等待你的选择", doneShort: "已收到选择" };
  }
}

function findRunningToolBlock(messages: ChatMessage[]): Extract<MessageBlock, { type: "tool_capsule" }> | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    for (let j = msg.blocks.length - 1; j >= 0; j--) {
      const blk = msg.blocks[j];
      if (blk.type === "tool_capsule" && blk.state === "running") {
        return blk;
      }
    }
    if (msg.status !== "streaming") break;
  }
  return null;
}

function hasTextOutput(msg?: ChatMessage): boolean {
  if (!msg) return false;
  return msg.blocks.some((b) => b.type === "text" && b.markdown.trim().length > 0);
}

function isWideDesktopLabel(text: string): boolean {
  return Array.from(text).length > 10;
}

function latestTerminalOutcome(messages: ChatMessage[], tasks: TaskSummary[]): "complete" | "error" | "stopped" {
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  if (lastAssistant?.status === "error") return "error";
  if (lastAssistant?.status === "stopped") return "stopped";
  const lastTask = tasks.at(-1);
  if (lastTask?.state === "failed") return "error";
  if (lastTask?.state === "canceled") return "stopped";
  return "complete";
}

export function deriveIslandSnapshot(input: IslandStateInput): IslandSnapshot {
  const modelTag = input.activeModelId?.trim() || "";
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
      decision: pendingDecision,
    };
  }

  const activeTask = [...input.tasks]
    .reverse()
    .find((t) =>
      t.state === "running" ||
      t.state === "queued" ||
      t.state === "waiting_decision",
    );
  if (activeTask) {
    const hintText = [activeTask.toolCapsule, activeTask.stepLabel, activeTask.title].filter(Boolean).join(" ");
    const inferred =
      activeTask.state === "waiting_decision"
        ? { icon: "shield" as const, mobileStatus: "待确认", doneShort: "已收到确认" }
        : activeTask.state === "queued"
          ? { icon: "hourglass" as const, mobileStatus: "排队中", doneShort: "任务已完成" }
          : inferActivityForTool(hintText);
    const desktopStatus = activeTask.stepLabel?.trim() || activeTask.title || inferred.mobileStatus;
    const progress =
      activeTask.state === "queued"
        ? 0.22
        : activeTask.state === "waiting_decision"
          ? 0.62
          : 0.58;
    return {
      phase: "running",
      icon: inferred.icon,
      mobileStatus: inferred.mobileStatus,
      desktopStatus,
      desktopWide: isWideDesktopLabel(desktopStatus),
      doneShort: inferred.doneShort,
      runningTitle: activeTask.title || desktopStatus,
      runningSub: [activeTask.stepLabel, activeTask.toolCapsule].filter(Boolean).join(" · ") || "任务执行中",
      doneTitle: inferred.doneShort,
      doneSub: activeTask.title || "点击收起查看结果",
      stepChip: activeTask.state === "queued" ? "排队" : activeTask.state === "waiting_decision" ? "待确认" : "执行中",
      cmdLine: activeTask.toolCapsule || `task.run("${activeTask.taskId}")`,
      outputLine: `${inferred.doneShort} · ${activeTask.title}`,
      progress,
      steps: [
        { label: "接收任务与检查状态", status: "done" },
        { label: activeTask.stepLabel || activeTask.title || "正在处理", status: "active", meta: "进行中" },
        { label: "汇总输出并更新会话", status: "pending", meta: "等待" },
      ],
      task: activeTask,
    };
  }

  if (input.generating || input.awaitingReply) {
    const lastStreaming = [...input.messages].reverse().find((m) => m.role === "assistant" && m.status === "streaming");
    const toolBlock = findRunningToolBlock(input.messages);
    if (toolBlock) {
      const inferred = inferActivityForTool(`${toolBlock.tool_name} ${toolBlock.label}`);
      const desktopStatus = toolBlock.label?.trim() || `调用 ${toolBlock.tool_name}`;
      return {
        phase: "running",
        icon: inferred.icon,
        mobileStatus: inferred.mobileStatus,
        desktopStatus,
        desktopWide: isWideDesktopLabel(desktopStatus),
        doneShort: inferred.doneShort,
        runningTitle: `正在调用 ${toolBlock.tool_name}`,
        runningSub: toolBlock.detail || toolBlock.label || (modelTag ? `${modelTag} · 工具执行中` : "工具执行中"),
        doneTitle: inferred.doneShort,
        doneSub: toolBlock.label || "已完成工具调用",
        stepChip: "工具",
        cmdLine: `tool.${toolBlock.tool_name}(...)`,
        outputLine: `${inferred.doneShort} · ${toolBlock.tool_name}`,
        progress: 0.62,
        steps: [
          { label: "解析指令与工具参数", status: "done" },
          { label: desktopStatus, status: "active", meta: "进行中" },
          { label: "整理工具返回并回复", status: "pending", meta: "等待" },
        ],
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
        cmdLine: modelTag ? `reason.stream("${modelTag}")` : "reason.stream()",
        outputLine: "推理与正文输出已完成",
        progress: 0.45,
        steps: [
          { label: "理解上下文与约束", status: "done" },
          { label: "深度推演候选方案", status: "active", meta: "进行中" },
          { label: "输出最终回复", status: "pending", meta: "等待" },
        ],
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
        cmdLine: modelTag ? `chat.stream("${modelTag}")` : "chat.stream()",
        outputLine: "本轮流式回复已完成",
        progress: 0.72,
        steps: [
          { label: "已连接模型通道", status: "done" },
          { label: "流式生成回复内容", status: "active", meta: "进行中" },
          { label: "完成落盘与状态收敛", status: "pending", meta: "等待" },
        ],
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
      cmdLine: modelTag ? `chat.request("${modelTag}")` : "chat.request()",
      outputLine: "已收到模型首段输出",
      progress: 0.25,
      steps: [
        { label: "整理消息与上下文", status: "done" },
        { label: "等待模型返回首段内容", status: "active", meta: "进行中" },
        { label: "流式输出并完成", status: "pending", meta: "等待" },
      ],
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
    terminalOutcome: latestTerminalOutcome(input.messages, input.tasks),
  };
}
