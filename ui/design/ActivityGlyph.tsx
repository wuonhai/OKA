import {
  Animated,
  Canvas,
  cleanup,
  createAnimatedValue,
  reduceMotion,
  View,
  type AnimatedNode,
  type CanvasNumber,
  type CanvasRenderingContext2D,
  type CompositeAnimation,
} from "nsh";
import { ink } from "./controls";

export const ACTIVITY_ICONS = [
  // chat (8): 对话、输入与思考
  "switch",
  "streaming",
  "thinking",
  "bulb",
  "book",
  "hourglass",
  "check",
  "voice",
  // code (8): 代码、终端与工程
  "terminal",
  "edit_doc",
  "toolbox",
  "calendar",
  "code_diff",
  "bug_fix",
  "git_branch",
  "deploy",
  // web (8): 联网、检索与文件
  "search",
  "web_browse",
  "download",
  "upload",
  "folder_scan",
  "image_gen",
  "translate",
  "link_mcp",
  // memory (8): 记忆、规划与协同
  "memory",
  "note",
  "checklist",
  "budget",
  "chart",
  "compare",
  "swarm",
  "compress",
  // control (7): 决策、护栏与控制
  "choices",
  "steer",
  "shield",
  "retry",
  "pause",
  "alert",
  "qr_scan",
] as const;

export type ActivityIconName = (typeof ACTIVITY_ICONS)[number];
export type ActivityGroup = "chat" | "code" | "web" | "memory" | "control";

export interface ActivityMeta {
  label: string;
  motion: string;
  duration: number;
  group: ActivityGroup;
  redesigned?: boolean;
  isNew?: boolean;
}

export const ACTIVITY_META: Record<ActivityIconName, ActivityMeta> = {
  // chat (8)
  switch:      { label: "等待输入",   motion: "typewriter-wait",     duration: 2400, group: "chat",    redesigned: true },
  streaming:   { label: "正在回复",   motion: "reply-stream",        duration: 2200, group: "chat" },
  thinking:    { label: "正在思考",   motion: "atom-dual-orbit",     duration: 3200, group: "chat" },
  bulb:        { label: "灵光一现",   motion: "bulb-ignite",         duration: 2400, group: "chat" },
  book:        { label: "正在阅读",   motion: "book-flip",           duration: 3000, group: "chat" },
  hourglass:   { label: "等待响应",   motion: "sand-flip",           duration: 3200, group: "chat",    redesigned: true },
  check:       { label: "完成了",     motion: "object-stamp",        duration: 4600, group: "chat" },
  voice:       { label: "语音听写",   motion: "voice-wave",          duration: 1800, group: "chat",    isNew: true },

  // code (8)
  terminal:    { label: "正在执行",   motion: "terminal-type",       duration: 2400, group: "code" },
  edit_doc:    { label: "正在编辑",   motion: "object-write",        duration: 1900, group: "code" },
  toolbox:     { label: "准备工具",   motion: "lid-pop",             duration: 2600, group: "code",    redesigned: true },
  calendar:    { label: "定时计划",   motion: "date-hop",            duration: 2800, group: "code" },
  code_diff:   { label: "代码重构",   motion: "code-pulse",          duration: 2800, group: "code",    isNew: true },
  bug_fix:     { label: "排查修复",   motion: "bug-scan",            duration: 2600, group: "code",    isNew: true },
  git_branch:  { label: "版本提交",   motion: "git-merge",           duration: 3200, group: "code",    isNew: true },
  deploy:      { label: "构建发布",   motion: "launch-lift",         duration: 2600, group: "code",    isNew: true },

  // web (8)
  search:      { label: "正在查找",   motion: "object-scan",         duration: 3000, group: "web" },
  web_browse:  { label: "浏览网页",   motion: "globe-spin",          duration: 3600, group: "web",     isNew: true },
  download:    { label: "下载拉取",   motion: "drop-in",             duration: 2200, group: "web",     isNew: true },
  upload:      { label: "上传同步",   motion: "lift-out",            duration: 2200, group: "web",     isNew: true },
  folder_scan: { label: "扫描目录",   motion: "dir-scan",            duration: 2800, group: "web",     isNew: true },
  image_gen:   { label: "图像视觉",   motion: "vision-spark",        duration: 3200, group: "web",     isNew: true },
  translate:   { label: "翻译转换",   motion: "lang-swap",           duration: 3200, group: "web",     isNew: true },
  link_mcp:    { label: "连接插件",   motion: "plug-link",           duration: 3000, group: "web",     isNew: true },

  // memory (8)
  memory:      { label: "正在回忆",   motion: "constellation-pulse", duration: 2800, group: "memory" },
  note:        { label: "正在记录",   motion: "note-write",          duration: 2600, group: "memory" },
  checklist:   { label: "整理目标",   motion: "checklist-tick",      duration: 2800, group: "memory" },
  budget:      { label: "测算预算",   motion: "coin-flip",           duration: 2800, group: "memory",  redesigned: true },
  chart:       { label: "数据分析",   motion: "bars-pulse",          duration: 2400, group: "memory" },
  compare:     { label: "对比方案",   motion: "cards-weigh",         duration: 2600, group: "memory" },
  swarm:       { label: "并行协作",   motion: "swarm-sync",          duration: 3400, group: "memory",  isNew: true },
  compress:    { label: "压缩上下文", motion: "compact-squeeze",     duration: 2800, group: "memory",  isNew: true },

  // control (7)
  choices:     { label: "等待选择",   motion: "choice-fork-extend",  duration: 2600, group: "control", redesigned: true },
  steer:       { label: "调整方向",   motion: "course-trace",        duration: 2400, group: "control", redesigned: true },
  shield:      { label: "等你确认",   motion: "shield-guard",        duration: 2800, group: "control" },
  retry:       { label: "正在重试",   motion: "object-turn",         duration: 4200, group: "control" },
  pause:       { label: "已暂停",     motion: "pause-bars",          duration: 2600, group: "control" },
  alert:       { label: "需要留意",   motion: "alert-pulse",         duration: 2600, group: "control" },
  qr_scan:     { label: "扫码接管",   motion: "qr-laser",            duration: 2400, group: "control", isNew: true },
};

const MOOD_LABELS: Record<string, string> = {
  typing: "正在输入",
  attachment: "已附加文件",
  idle: "空闲",
  waiting: "等待响应",
  thinking: "正在思考",
  idea: "灵光一现",
  writing: "正在回复",
  reading: "正在阅读",
  searching: "正在查找",
  editing: "正在编辑",
  recalling: "正在回忆",
  noting: "正在记录",
  preparing: "准备工具",
  working: "正在执行",
  asking: "等待选择",
  checking: "等你确认",
  retrying: "正在重试",
  paused: "已暂停",
  done: "完成了",
  error: "连接中断",
  stopped: "已停止",
  review: "等你核实",
  incomplete: "输出已截断",
  voice: "语音听写",
  listening: "语音听写",
  coding: "代码重构",
  refactoring: "代码重构",
  debugging: "排查修复",
  fixing: "排查修复",
  committing: "版本提交",
  git: "版本提交",
  deploying: "构建发布",
  building: "构建发布",
  browsing: "浏览网页",
  web: "浏览网页",
  downloading: "下载拉取",
  fetching: "下载拉取",
  uploading: "上传同步",
  syncing: "上传同步",
  scanning: "扫描目录",
  indexing: "扫描目录",
  imaging: "图像视觉",
  vision: "图像视觉",
  translating: "翻译转换",
  connecting: "连接插件",
  mcp: "连接插件",
  swarm: "并行协作",
  parallel: "并行协作",
  compacting: "压缩上下文",
  compressing: "压缩上下文",
  qr_takeover: "扫码接管",
  scanning_qr: "扫码接管",
  steering: "调整方向",
  scheduling: "定时计划",
};

const MOOD_OBJECTS: Record<string, ActivityIconName> = {
  idle: "switch",
  typing: "streaming",
  attachment: "book",
  thinking: "thinking",
  idea: "bulb",
  reading: "book",
  writing: "streaming",
  waiting: "hourglass",
  done: "check",
  searching: "search",
  editing: "edit_doc",
  recalling: "memory",
  noting: "note",
  preparing: "toolbox",
  working: "terminal",
  asking: "choices",
  checking: "shield",
  retrying: "retry",
  paused: "pause",
  error: "alert",
  stopped: "pause",
  review: "alert",
  incomplete: "alert",
  voice: "voice",
  listening: "voice",
  coding: "code_diff",
  refactoring: "code_diff",
  debugging: "bug_fix",
  fixing: "bug_fix",
  committing: "git_branch",
  git: "git_branch",
  deploying: "deploy",
  building: "deploy",
  browsing: "web_browse",
  web: "web_browse",
  downloading: "download",
  fetching: "download",
  uploading: "upload",
  syncing: "upload",
  scanning: "folder_scan",
  indexing: "folder_scan",
  imaging: "image_gen",
  vision: "image_gen",
  translating: "translate",
  connecting: "link_mcp",
  mcp: "link_mcp",
  swarm: "swarm",
  parallel: "swarm",
  compacting: "compress",
  compressing: "compress",
  qr_takeover: "qr_scan",
  scanning_qr: "qr_scan",
  steering: "steer",
  scheduling: "calendar",
};

export function moodLabel(mood: string): string {
  return MOOD_LABELS[mood] ?? "空闲";
}

export function moodActivity(mood: string): ActivityIconName {
  return Object.hasOwn(MOOD_OBJECTS, mood) ? MOOD_OBJECTS[mood] : "switch";
}

export function createActivityAnimation(icon: ActivityIconName | (() => ActivityIconName)) {
  const phase = createAnimatedValue(0);
  let activeLoop: CompositeAnimation | undefined;
  const durationFor = () => ACTIVITY_META[typeof icon === "function" ? icon() : icon].duration;

  const stop = () => {
    if (activeLoop) {
      activeLoop.stop();
      activeLoop = undefined;
    }
    void phase.stop();
  };

  const reset = () => {
    stop();
    phase.set(0);
  };

  const start = () => {
    stop();
    phase.set(0);
    if (reduceMotion()) return;
    activeLoop = Animated.loop(
      Animated.timing(phase, { toValue: 1000, duration: durationFor(), easing: "linear" }),
      { resetBeforeIteration: true },
    );
    void activeLoop.start();
  };

  const playOnce = () => {
    stop();
    phase.set(0);
    if (reduceMotion()) return;
    void phase.timing(1000, { duration: durationFor(), easing: "linear" });
  };

  cleanup(() => {
    stop();
  });

  return { phase, start, stop, playOnce, reset };
}

type BetweenFn = (inputRange: number[], outputRange: number[]) => CanvasNumber;

function drawRoundedBox(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill?: boolean,
) {
  c.beginPath();
  c.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
  c.arc(x + w - r, y + r, r, 1.5 * Math.PI, 0);
  c.arc(x + w - r, y + h - r, r, 0, 0.5 * Math.PI);
  c.arc(x + r, y + h - r, r, 0.5 * Math.PI, Math.PI);
  c.closePath();
  if (fill) c.fill();
  c.stroke();
}

function drawLine(
  c: CanvasRenderingContext2D,
  x1: CanvasNumber,
  y1: CanvasNumber,
  x2: CanvasNumber,
  y2: CanvasNumber,
) {
  c.beginPath();
  c.moveTo(x1, y1);
  c.lineTo(x2, y2);
  c.stroke();
}

/**
 * Pure renderer on a 24x24 grid matching RailGlyph's rounded-monoline aesthetic.
 * All animated parameters use strictly increasing [0, 1000] ranges and pre-baked numeric keyframes.
 */
export function renderActivityGlyph(
  c: CanvasRenderingContext2D,
  icon: ActivityIconName,
  between: BetweenFn,
  opts?: { color?: string; accent?: string; strokeWidth?: number },
) {
  const stroke = opts?.color ?? ink();
  const accent = opts?.accent ?? "#3b82f6";
  c.strokeStyle = stroke;
  c.fillStyle = stroke;
  c.lineWidth = opts?.strokeWidth ?? 1.75;
  c.lineCap = "round";
  c.lineJoin = "round";

  switch (icon) {
    // =========================================================================
    // SPOTLIGHT REDESIGNED 6 ICONS (Per-Stroke Kinetic, Zero Whole-Icon Wobble)
    // =========================================================================
    case "switch": {
      // 等待输入: Animated typewriter / keyboard with rising paper carriage, blinking caret & tapping keys
      const pt = [0, 220, 440, 660, 840, 1000];
      const pyTop = between(pt, [4.2, 3.6, 3.1, 2.7, 3.6, 4.2]);
      const pyRad = between(pt, [5.4, 4.8, 4.3, 3.9, 4.8, 5.4]);
      const lineY = between(pt, [6.8, 6.2, 5.7, 5.3, 6.2, 6.8]);
      const lineX2 = between(pt, [9.2, 10.8, 12.4, 13.6, 11.4, 9.2]);
      const caretX = between(pt, [10.0, 11.6, 13.2, 14.6, 12.4, 10.0]);
      const caretY1 = between(pt, [5.6, 5.0, 4.5, 4.1, 5.0, 5.6]);
      const caretY2 = between(pt, [8.0, 7.4, 6.9, 6.5, 7.4, 8.0]);
      const bt = [0, 200, 250, 460, 510, 740, 790, 1000];

      // Rising paper sheet emerging above body
      c.beginPath();
      c.moveTo(6.8, 9.4);
      c.lineTo(6.8, pyRad);
      c.quadraticCurveTo(6.8, pyTop, 8.0, pyTop);
      c.lineTo(16.0, pyTop);
      c.quadraticCurveTo(17.2, pyTop, 17.2, pyRad);
      c.lineTo(17.2, 9.4);
      c.stroke();

      // Faint typed dash growing with carriage
      c.save();
      c.globalAlpha = 0.6;
      drawLine(c, 8.8, lineY, lineX2, lineY);
      c.restore();

      // Blinking accent text caret
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(bt, [1, 1, 0.15, 0.15, 1, 1, 0.2, 1]);
      drawLine(c, caretX, caretY1, caretX, caretY2);
      c.restore();

      // Steady rounded typewriter / keyboard body
      drawRoundedBox(c, 2.6, 9.4, 18.8, 11.0, 3.0);

      // 3 tactile top keys pressing down sequentially
      const k1t = [0, 120, 190, 260, 1000];
      const k2t = [0, 340, 410, 480, 1000];
      const k3t = [0, 560, 630, 700, 1000];
      const k1y = between(k1t, [13.0, 13.0, 14.1, 13.0, 13.0]);
      const k2y = between(k2t, [13.0, 13.0, 14.1, 13.0, 13.0]);
      const k3y = between(k3t, [13.0, 13.0, 14.1, 13.0, 13.0]);

      drawLine(c, 5.5, k1y, 8.1, k1y);
      drawLine(c, 10.7, k2y, 13.3, k2y);
      drawLine(c, 15.9, k3y, 18.5, k3y);

      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(k1t, [0, 0, 1, 0, 0]);
      drawLine(c, 5.5, k1y, 8.1, k1y);
      c.restore();
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(k2t, [0, 0, 1, 0, 0]);
      drawLine(c, 10.7, k2y, 13.3, k2y);
      c.restore();
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(k3t, [0, 0, 1, 0, 0]);
      drawLine(c, 15.9, k3y, 18.5, k3y);
      c.restore();

      // Wide spacebar clicking down in accent
      const sbt = [0, 760, 830, 900, 1000];
      const sby = between(sbt, [16.8, 16.8, 17.8, 16.8, 16.8]);
      drawLine(c, 7.6, sby, 16.4, sby);
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(sbt, [0.3, 0.3, 1, 0.3, 0.3]);
      drawLine(c, 7.6, sby, 16.4, sby);
      c.restore();
      return;
    }

    case "hourglass": {
      // 等待响应: Upright sand drain with staggered droplets + seamless 180° flip
      const ft = [0, 560, 640, 920, 1000];
      const sandAlpha = between(ft, [1, 1, 0, 0, 1]);
      const st = [0, 560, 640, 920, 1000];

      c.save();
      c.translate(12, 12);
      c.rotate(between(ft, [0, 0, 0, Math.PI, Math.PI]));
      c.translate(-12, -12);

      // Symmetric caps and glass contour
      drawLine(c, 6.2, 3.5, 17.8, 3.5);
      drawLine(c, 6.2, 20.5, 17.8, 20.5);
      c.beginPath();
      c.moveTo(7.4, 3.5);
      c.bezierCurveTo(7.4, 9.0, 10.8, 10.8, 10.8, 12);
      c.bezierCurveTo(10.8, 13.2, 7.4, 15.0, 7.4, 20.5);
      c.moveTo(16.6, 3.5);
      c.bezierCurveTo(16.6, 9.0, 13.2, 10.8, 13.2, 12);
      c.bezierCurveTo(13.2, 13.2, 16.6, 15.0, 16.6, 20.5);
      c.stroke();

      // Top draining sand meniscus
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = sandAlpha;
      const topY = between(st, [6.2, 10.2, 10.2, 6.2, 6.2]);
      const topLX = between(st, [8.8, 11.1, 11.1, 8.8, 8.8]);
      const topRX = between(st, [15.2, 12.9, 12.9, 15.2, 15.2]);
      drawLine(c, topLX, topY, topRX, topY);
      c.restore();

      // Bottom growing sand mound
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between([0, 80, 560, 640, 920, 1000], [0, 0.9, 1, 0, 0, 0]);
      const botApex = between(st, [19.4, 15.8, 15.8, 19.4, 19.4]);
      const botLX = between(st, [11.0, 8.6, 8.6, 11.0, 11.0]);
      const botRX = between(st, [13.0, 15.4, 15.4, 13.0, 13.0]);
      c.beginPath();
      c.moveTo(botLX, 19.4);
      c.lineTo(12, botApex);
      c.lineTo(botRX, 19.4);
      c.stroke();
      c.restore();

      // Two staggered falling accent droplets
      const d1t = [0, 140, 280, 420, 560, 1000];
      c.save();
      c.fillStyle = accent;
      c.globalAlpha = between(d1t, [0, 1, 0, 1, 0, 0]);
      c.beginPath();
      c.arc(12, between(d1t, [11.4, 14.8, 17.8, 14.6, 17.8, 11.4]), 0.95, 0, Math.PI * 2);
      c.fill();
      c.restore();

      const d2t = [0, 70, 210, 350, 490, 560, 1000];
      c.save();
      c.fillStyle = accent;
      c.globalAlpha = between(d2t, [0, 0.9, 1, 0.9, 1, 0, 0]);
      c.beginPath();
      c.arc(12, between(d2t, [12.0, 13.2, 16.4, 13.2, 16.4, 18.0, 12.0]), 0.85, 0, Math.PI * 2);
      c.fill();
      c.restore();

      c.restore();
      return;
    }

    case "toolbox": {
      // 准备工具: Steady lower box while top lid + handle physically lift open revealing spark diamond
      const lt = [0, 180, 340, 620, 780, 1000];
      const lidDy = between(lt, [0, 0, -2.8, -2.8, 0, 0]);
      const spA = between(lt, [0, 0, 1, 0.9, 0, 0]);
      const spS = between(lt, [0.4, 0.4, 1.15, 0.95, 0.4, 0.4]);

      // Steady lower tray body
      c.beginPath();
      c.moveTo(3.0, 12.4);
      c.lineTo(3.0, 17.4);
      c.quadraticCurveTo(3.0, 20.4, 6.0, 20.4);
      c.lineTo(18.0, 20.4);
      c.quadraticCurveTo(21.0, 20.4, 21.0, 17.4);
      c.lineTo(21.0, 12.4);
      c.closePath();
      c.stroke();

      // Inner spark diamond flashing inside revealed gap
      c.save();
      c.translate(12, 11.4);
      c.scale(spS, spS);
      c.strokeStyle = accent;
      c.globalAlpha = spA;
      drawLine(c, -2.1, 0, 2.1, 0);
      drawLine(c, 0, -1.9, 0, 1.9);
      c.restore();

      // Lifting top lid + handle + accent latch
      c.save();
      c.translate(0, lidDy);
      c.beginPath();
      c.moveTo(8.8, 7.6);
      c.lineTo(8.8, 5.8);
      c.quadraticCurveTo(8.8, 4.6, 10.0, 4.6);
      c.lineTo(14.0, 4.6);
      c.quadraticCurveTo(15.2, 4.6, 15.2, 5.8);
      c.lineTo(15.2, 7.6);
      c.stroke();
      c.beginPath();
      c.moveTo(3.0, 12.4);
      c.lineTo(3.0, 10.2);
      c.quadraticCurveTo(3.0, 7.6, 5.6, 7.6);
      c.lineTo(18.4, 7.6);
      c.quadraticCurveTo(21.0, 7.6, 21.0, 10.2);
      c.lineTo(21.0, 12.4);
      c.closePath();
      c.stroke();
      c.save();
      c.strokeStyle = accent;
      drawLine(c, 10.4, 12.4, 13.6, 12.4);
      c.restore();
      c.restore();
      return;
    }

    case "budget": {
      // 测算预算: 3D coin flip via foreshortened ellipse & horizontal ¥ scale (zero wobble)
      const ft = [0, 200, 400, 500, 600, 800, 1000];
      const rx = between(ft, [8.6, 8.6, 3.2, 1.4, 3.2, 8.6, 8.6]);
      const sx = between(ft, [1.0, 1.0, 0.36, 0.14, 0.36, 1.0, 1.0]);
      const cy = between(ft, [12.0, 11.7, 10.5, 10.1, 10.5, 11.7, 12.0]);

      c.save();
      c.translate(12, cy);

      // Coin rim
      c.beginPath();
      c.ellipse(0, 0, rx, 8.6, 0, 0, Math.PI * 2);
      c.stroke();

      // Inner ¥ glyph foreshortening horizontally in accent
      c.save();
      c.scale(sx, 1);
      c.strokeStyle = accent;
      c.globalAlpha = between(ft, [0.95, 1, 0.55, 0.25, 0.55, 1, 0.95]);
      c.beginPath();
      c.moveTo(-3.0, -4.0);
      c.lineTo(0, -0.2);
      c.lineTo(3.0, -4.0);
      c.stroke();
      drawLine(c, 0, -0.2, 0, 4.6);
      drawLine(c, -2.8, 0.6, 2.8, 0.6);
      drawLine(c, -2.8, 2.9, 2.8, 2.9);
      c.restore();

      c.restore();

      // Tiny peak gleam star above coin at midpoint of flip
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(ft, [0, 0, 0.5, 1, 0.5, 0, 0]);
      drawLine(c, 12, 1.2, 12, 2.6);
      drawLine(c, 11.3, 1.9, 12.7, 1.9);
      c.restore();
      return;
    }

    case "choices": {
      // 等待选择: Upright Y-fork with stem pulsing then active left / right branch extension
      const lt = [0, 120, 260, 400, 490, 1000];
      const rt = [0, 500, 620, 760, 900, 990, 1000];

      // Faint full Y-fork guide
      c.save();
      c.globalAlpha = 0.3;
      drawLine(c, 12, 20.4, 12, 13.4);
      c.beginPath();
      c.moveTo(12, 13.4);
      c.quadraticCurveTo(12, 9.4, 5.6, 6.2);
      c.moveTo(5.6, 9.6);
      c.lineTo(5.6, 6.2);
      c.lineTo(9.0, 6.2);
      c.moveTo(12, 13.4);
      c.quadraticCurveTo(12, 9.4, 18.4, 6.2);
      c.moveTo(15.0, 6.2);
      c.lineTo(18.4, 6.2);
      c.lineTo(18.4, 9.6);
      c.stroke();
      c.restore();

      // Active stem pulse (left cycle & right cycle)
      c.save();
      c.strokeStyle = accent;
      const stT = [0, 120, 400, 500, 620, 900, 1000];
      c.globalAlpha = between(stT, [0.25, 1, 0.7, 0.25, 1, 0.7, 0.25]);
      drawLine(c, 12, 20.4, 12, between(stT, [20.4, 13.4, 13.4, 20.4, 13.4, 13.4, 20.4]));
      c.restore();

      // Left branch extending & arrowhead popping
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(lt, [0, 1, 1, 1, 0, 0]);
      c.beginPath();
      c.moveTo(12, 13.4);
      c.lineTo(between(lt, [12, 12, 10.6, 10.6, 10.6, 12]), between(lt, [13.4, 13.4, 10.2, 10.2, 10.2, 13.4]));
      c.lineTo(between(lt, [12, 12, 10.6, 5.6, 5.6, 12]), between(lt, [13.4, 13.4, 10.2, 6.2, 6.2, 13.4]));
      c.stroke();
      c.globalAlpha = between(lt, [0, 0, 0.2, 1, 0, 0]);
      c.beginPath();
      c.moveTo(5.6, 9.6);
      c.lineTo(5.6, 6.2);
      c.lineTo(9.0, 6.2);
      c.stroke();
      c.restore();

      // Right branch extending & arrowhead popping
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(rt, [0, 0, 1, 1, 1, 0, 0]);
      c.beginPath();
      c.moveTo(12, 13.4);
      c.lineTo(between(rt, [12, 12, 13.4, 13.4, 13.4, 13.4, 12]), between(rt, [13.4, 13.4, 10.2, 10.2, 10.2, 10.2, 13.4]));
      c.lineTo(between(rt, [12, 12, 13.4, 18.4, 18.4, 18.4, 12]), between(rt, [13.4, 13.4, 10.2, 6.2, 6.2, 6.2, 13.4]));
      c.stroke();
      c.globalAlpha = between(rt, [0, 0, 0, 0.2, 1, 0, 0]);
      c.beginPath();
      c.moveTo(15.0, 6.2);
      c.lineTo(18.4, 6.2);
      c.lineTo(18.4, 9.6);
      c.stroke();
      c.restore();
      return;
    }

    case "steer": {
      // 调整方向: Steady pivot & faint straight path + curved accent trajectory actively tracing out
      const ct = [0, 150, 300, 450, 600, 820, 940, 1000];
      const curveAlpha = between(ct, [0, 1, 1, 1, 1, 1, 0, 0]);
      const headAlpha = between(ct, [0, 0, 0, 0, 1, 1, 0, 0]);

      // Faint old straight path
      c.save();
      c.globalAlpha = 0.28;
      drawLine(c, 5.2, 18.8, 11.4, 12.6);
      c.restore();

      // Steady pivot dot
      c.beginPath();
      c.arc(5.2, 18.8, 1.55, 0, Math.PI * 2);
      c.fill();

      // Progressive quadratic trace along P0(5.2,18.8), P1(9.6,13.2), P2(19.4,6.4)
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = curveAlpha;
      c.beginPath();
      c.moveTo(5.2, 18.8);
      c.lineTo(
        between(ct, [5.2, 7.74, 7.74, 7.74, 7.74, 7.74, 7.74, 5.2]),
        between(ct, [18.8, 15.93, 15.93, 15.93, 15.93, 15.93, 15.93, 18.8]),
      );
      c.lineTo(
        between(ct, [5.2, 7.74, 10.95, 10.95, 10.95, 10.95, 10.95, 5.2]),
        between(ct, [18.8, 15.93, 12.90, 12.90, 12.90, 12.90, 12.90, 18.8]),
      );
      c.lineTo(
        between(ct, [5.2, 7.74, 10.95, 14.84, 14.84, 14.84, 14.84, 5.2]),
        between(ct, [18.8, 15.93, 12.90, 9.73, 9.73, 9.73, 9.73, 18.8]),
      );
      c.lineTo(
        between(ct, [5.2, 7.74, 10.95, 14.84, 19.4, 19.4, 19.4, 5.2]),
        between(ct, [18.8, 15.93, 12.90, 9.73, 6.4, 6.4, 6.4, 18.8]),
      );
      c.stroke();

      // Arrowhead popping forward at completion
      c.globalAlpha = headAlpha;
      const hx = between(ct, [19.4, 19.4, 19.4, 19.4, 19.4, 20.0, 20.0, 19.4]);
      const hy = between(ct, [6.4, 6.4, 6.4, 6.4, 6.4, 5.9, 5.9, 6.4]);
      c.translate(hx, hy);
      c.translate(-19.4, -6.4);
      c.beginPath();
      c.moveTo(15.2, 5.8);
      c.lineTo(19.4, 6.4);
      c.lineTo(18.6, 10.6);
      c.stroke();
      c.restore();
      return;
    }

    // =========================================================================
    // REMAINING 18 CORE ICONS (Per-Stroke Kinetics, Zero Whole-Icon Wobble)
    // =========================================================================
    case "streaming": {
      // 正在回复: RailGlyph-style speech bubble with live left-to-right streaming lines + tip dot
      const t = [0, 500, 1000];
      const st = [0, 340, 420, 720, 860, 940, 1000];
      c.save();
      c.translate(0, between(t, [0, -1.1, 0]));
      c.beginPath();
      c.moveTo(4.5, 16);
      c.bezierCurveTo(-0.5, 9.8, 5.0, 3.0, 12.0, 3.0);
      c.bezierCurveTo(18.0, 3.0, 21.8, 6.6, 21.8, 11.6);
      c.bezierCurveTo(21.8, 17.4, 16.4, 21.6, 8.3, 19.3);
      c.lineTo(2.8, 20.8);
      c.lineTo(4.5, 16);
      c.stroke();
      c.save();
      c.globalAlpha = between(st, [0.25, 1, 1, 1, 1, 0, 0.25]);
      drawLine(c, 7.4, 9.4, between(st, [7.4, 16.4, 16.4, 16.4, 16.4, 16.4, 7.4]), 9.4);
      c.restore();
      c.save();
      c.globalAlpha = between(st, [0, 0, 1, 1, 1, 0, 0]);
      drawLine(c, 7.4, 13.4, between(st, [7.4, 7.4, 7.4, 14.2, 14.2, 14.2, 7.4]), 13.4);
      c.restore();
      c.save();
      c.fillStyle = accent;
      c.globalAlpha = between(st, [1, 1, 1, 1, 0.2, 0, 1]);
      c.beginPath();
      c.arc(
        between(st, [7.4, 16.4, 7.4, 14.2, 14.2, 14.2, 7.4]),
        between(st, [9.4, 9.4, 13.4, 13.4, 13.4, 13.4, 9.4]),
        1.15,
        0,
        Math.PI * 2,
      );
      c.fill();
      c.restore();
      c.restore();
      return;
    }

    case "thinking": {
      // 正在思考: Poised orbital atom with TWO counter-phase accent particles & breathing nucleus
      const ot = [0, 125, 250, 375, 500, 625, 750, 875, 1000];
      const nt = [0, 250, 500, 750, 1000];

      c.save();
      c.translate(12, 12);

      // Orbit 1 (+30°) with clockwise particle
      c.save();
      c.rotate(Math.PI / 6);
      c.beginPath();
      c.ellipse(0, 0, 9.4, 4.0, 0, 0, Math.PI * 2);
      c.stroke();
      c.fillStyle = accent;
      c.beginPath();
      c.arc(
        between(ot, [9.4, 6.65, 0, -6.65, -9.4, -6.65, 0, 6.65, 9.4]),
        between(ot, [0, 2.83, 4.0, 2.83, 0, -2.83, -4.0, -2.83, 0]),
        1.45,
        0,
        Math.PI * 2,
      );
      c.fill();
      c.restore();

      // Orbit 2 (-30°) with counter-clockwise opposite-phase particle
      c.save();
      c.rotate(-Math.PI / 6);
      c.beginPath();
      c.ellipse(0, 0, 9.4, 4.0, 0, 0, Math.PI * 2);
      c.stroke();
      c.fillStyle = accent;
      c.beginPath();
      c.arc(
        between(ot, [-9.4, -6.65, 0, 6.65, 9.4, 6.65, 0, -6.65, -9.4]),
        between(ot, [0, 2.83, 4.0, 2.83, 0, -2.83, -4.0, -2.83, 0]),
        1.35,
        0,
        Math.PI * 2,
      );
      c.fill();
      c.restore();

      // Breathing central nucleus
      c.fillStyle = stroke;
      c.beginPath();
      c.arc(0, 0, between(nt, [1.8, 2.2, 2.4, 2.1, 1.8]), 0, Math.PI * 2);
      c.fill();

      c.restore();
      return;
    }

    case "bulb": {
      // 灵光一现: Upright ignition pop + inner V-filament glow + 5 radial spark rays
      const t = [0, 140, 280, 540, 760, 1000];
      const sc = between(t, [1, 1.06, 0.99, 1.02, 1.0, 1]);
      const glowA = between(t, [0.25, 1, 0.85, 0.65, 0.3, 0.25]);

      c.save();
      c.translate(12, between(t, [18.8, 17.9, 18.8, 18.4, 18.8, 18.8]));
      c.scale(sc, sc);
      c.translate(-12, -18.8);

      c.beginPath();
      c.moveTo(9.4, 15.6);
      c.quadraticCurveTo(9.4, 13.8, 7.8, 12.2);
      c.arc(12, 9.6, 5.0, 2.6, Math.PI * 2 + 0.54, false);
      c.quadraticCurveTo(14.6, 13.8, 14.6, 15.6);
      c.closePath();
      c.stroke();
      drawLine(c, 9.7, 18.2, 14.3, 18.2);
      drawLine(c, 10.6, 20.6, 13.4, 20.6);

      // Inner V-filament pulsing in accent
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = glowA;
      c.beginPath();
      c.moveTo(10.6, 12.6);
      c.lineTo(12, 10.3);
      c.lineTo(13.4, 12.6);
      c.stroke();
      c.restore();

      // 5 radial spark rays shooting outward & retracting
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(t, [0.15, 1, 0.8, 0.45, 0.15, 0.15]);
      drawLine(c, 12, between(t, [3.0, 1.4, 2.0, 2.6, 3.0, 3.0]), 12, 3.4);
      drawLine(c, between(t, [6.2, 4.8, 5.4, 5.9, 6.2, 6.2]), between(t, [4.8, 3.5, 4.0, 4.5, 4.8, 4.8]), 6.9, 5.5);
      drawLine(c, between(t, [17.8, 19.2, 18.6, 18.1, 17.8, 17.8]), between(t, [4.8, 3.5, 4.0, 4.5, 4.8, 4.8]), 17.1, 5.5);
      drawLine(c, between(t, [4.8, 3.0, 3.8, 4.4, 4.8, 4.8]), 9.8, 5.2, 9.8);
      drawLine(c, between(t, [19.2, 21.0, 20.2, 19.6, 19.2, 19.2]), 9.8, 18.8, 9.8);
      c.restore();

      c.restore();
      return;
    }

    case "edit_doc": {
      const t = [0, 180, 440, 720, 1000];
      drawRoundedBox(c, 3.5, 3, 13.5, 18, 2.6);
      drawLine(c, 6.8, 7.8, 12.2, 7.8);
      drawLine(c, 6.8, 11.4, between(t, [10.4, 8.4, 12.8, 13.8, 10.4]), 11.4);
      drawLine(c, 6.8, 15.0, 10.2, 15.0);
      c.save();
      c.translate(between(t, [15.5, 14.3, 16.8, 17.5, 15.5]), between(t, [13.5, 14.2, 12.8, 12.0, 13.5]));
      c.rotate(between(t, [0, -0.06, 0.05, 0.02, 0]));
      c.strokeStyle = accent;
      c.beginPath();
      c.moveTo(4.2, -7.2);
      c.lineTo(-1.4, -1.6);
      c.lineTo(-2.2, 0.8);
      c.lineTo(0.2, 0);
      c.lineTo(5.8, -5.6);
      c.closePath();
      c.stroke();
      c.restore();
      return;
    }

    case "book": {
      // 正在阅读: Steady open book with TWO staggered seamless turning pages
      c.beginPath();
      c.moveTo(12, 6.5);
      c.quadraticCurveTo(8, 4.8, 3, 5.8);
      c.lineTo(3, 18.2);
      c.quadraticCurveTo(8, 17.2, 12, 19);
      c.quadraticCurveTo(16, 17.2, 21, 18.2);
      c.lineTo(21, 5.8);
      c.quadraticCurveTo(16, 4.8, 12, 6.5);
      c.stroke();
      drawLine(c, 12, 6.5, 12, 19);

      // Page leaf 1 (0..460, fades to 0 before reset)
      const p1t = [0, 70, 220, 400, 460, 520, 1000];
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(p1t, [0, 0.95, 0.95, 0.7, 0, 0, 0]);
      const p1m = between(p1t, [17.4, 15.8, 12.0, 7.6, 6.8, 17.4, 17.4]);
      const p1e = between(p1t, [17.2, 15.6, 12.0, 7.6, 6.8, 17.2, 17.2]);
      c.beginPath();
      c.moveTo(12, 6.8);
      c.quadraticCurveTo(p1m, 4.4, p1e, 6.2);
      c.lineTo(p1e, 17.6);
      c.quadraticCurveTo(p1m, 16.0, 12, 18.6);
      c.stroke();
      c.restore();

      // Page leaf 2 (340..840, fades to 0 before reset)
      const p2t = [0, 340, 410, 580, 780, 840, 900, 1000];
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(p2t, [0, 0, 0.9, 0.9, 0.65, 0, 0, 0]);
      const p2m = between(p2t, [17.4, 17.4, 15.6, 12.0, 7.6, 6.8, 17.4, 17.4]);
      const p2e = between(p2t, [17.2, 17.2, 15.4, 12.0, 7.6, 6.8, 17.2, 17.2]);
      c.beginPath();
      c.moveTo(12, 6.8);
      c.quadraticCurveTo(p2m, 4.4, p2e, 6.2);
      c.lineTo(p2e, 17.6);
      c.quadraticCurveTo(p2m, 16.0, 12, 18.6);
      c.stroke();
      c.restore();
      return;
    }

    case "search": {
      const t = [0, 250, 500, 750, 1000];
      c.save();
      c.translate(between(t, [10.0, 12.0, 13.6, 12.0, 10.0]), between(t, [12.0, 10.5, 12.0, 13.0, 12.0]));
      c.rotate(between(t, [-0.08, 0, 0.08, 0, -0.08]));
      const sc = between(t, [1.0, 1.03, 1.06, 1.02, 1.0]);
      c.scale(sc, sc);
      c.translate(-1.5, -1.5);
      c.beginPath();
      c.ellipse(0, 0, 7.6, between(t, [7.6, 5.8, 7.6, 6.4, 7.6]), Math.PI / 4, 0, Math.PI * 2);
      c.stroke();
      drawLine(c, 5.4, 5.4, 10.8, 10.8);
      c.restore();
      return;
    }

    case "terminal": {
      // 正在执行: Steady window, pulsing > prompt, command line typing out + blinking _ cursor tracking tip
      drawRoundedBox(c, 2.5, 4, 19, 16, 3.4);

      c.save();
      c.globalAlpha = between([0, 250, 500, 750, 1000], [0.75, 1, 0.75, 1, 0.75]);
      c.beginPath();
      c.moveTo(6.6, 9.4);
      c.lineTo(9.4, 12.0);
      c.lineTo(6.6, 14.6);
      c.stroke();
      c.restore();

      const tt = [0, 160, 320, 480, 620, 780, 880, 940, 1000];
      const cmdX2 = between(tt, [11.2, 12.4, 13.8, 15.6, 15.6, 15.6, 15.6, 11.2, 11.2]);
      c.save();
      c.globalAlpha = between(tt, [0, 1, 1, 1, 1, 1, 0, 0, 0]);
      drawLine(c, 11.2, 12.0, cmdX2, 12.0);
      c.restore();

      // Blinking accent _ cursor tracking typing tip
      const bt = [0, 180, 260, 420, 500, 660, 740, 900, 1000];
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(bt, [1, 1, 0.15, 0.15, 1, 1, 0.15, 0.15, 1]);
      drawLine(
        c,
        between(tt, [11.2, 12.4, 13.8, 15.6, 15.6, 15.6, 15.6, 11.2, 11.2]),
        13.8,
        between(tt, [13.2, 14.4, 15.8, 17.6, 17.6, 17.6, 17.6, 13.2, 13.2]),
        13.8,
      );
      c.restore();
      return;
    }

    case "retry": {
      c.save();
      c.translate(12, 12);
      c.rotate(between([0, 1000], [0, Math.PI * 2]));
      c.beginPath();
      c.arc(0, 0, 8.0, 0.35, 2.55);
      c.stroke();
      c.beginPath();
      c.moveTo(7.4, -0.2);
      c.lineTo(7.5, 2.9);
      c.lineTo(4.6, 2.1);
      c.stroke();
      c.save();
      c.strokeStyle = accent;
      c.beginPath();
      c.arc(0, 0, 8.0, Math.PI + 0.35, Math.PI + 2.55);
      c.stroke();
      c.beginPath();
      c.moveTo(-7.4, 0.2);
      c.lineTo(-7.5, -2.9);
      c.lineTo(-4.6, -2.1);
      c.stroke();
      c.restore();
      c.restore();
      return;
    }

    case "check": {
      const t = [0, 65, 130, 220, 580, 1000];
      c.save();
      c.translate(12, between(t, [12, 12.5, 10.8, 12, 11.0, 12]));
      c.rotate(between(t, [0, -0.13, 0.05, 0, 0, 0]));
      const sc = between(t, [1, 0.92, 1.07, 1, 1.02, 1]);
      c.scale(sc, sc);
      c.translate(-12, -12);
      drawRoundedBox(c, 2.5, 2.5, 19, 19, 4.5);
      const elbow = [0, 75, 130, 175, 260, 1000];
      const tip = [0, 75, 130, 175, 260, 360, 440, 540, 1000];
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between([0, 85, 130, 175, 225, 1000], [1, 1, 0.05, 0.05, 1, 1]);
      c.beginPath();
      c.moveTo(7.5, 12.8);
      c.lineTo(
        between(elbow, [10.6, 10.6, 7.5, 7.5, 10.6, 10.6]),
        between(elbow, [16.2, 16.2, 12.8, 12.8, 16.2, 16.2]),
      );
      c.lineTo(
        between(tip, [16.5, 10.6, 7.5, 7.5, 10.6, 15.0, 17.1, 16.5, 16.5]),
        between(tip, [8.2, 16.2, 12.8, 12.8, 16.2, 10.2, 7.3, 8.2, 8.2]),
      );
      c.stroke();
      c.restore();
      c.restore();
      return;
    }

    case "shield": {
      // 等你确认: Steady shield with elbow-tracing checkmark + protective expanding inner ring
      c.beginPath();
      c.moveTo(12, 2.8);
      c.lineTo(19.2, 5.6);
      c.lineTo(19.2, 11.2);
      c.bezierCurveTo(19.2, 16.0, 15.8, 19.6, 12, 21.2);
      c.bezierCurveTo(8.2, 19.6, 4.8, 16.0, 4.8, 11.2);
      c.lineTo(4.8, 5.6);
      c.closePath();
      c.stroke();

      // Expanding protective inner pulse ring
      const rt = [0, 320, 820, 1000];
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(rt, [0, 0.55, 0, 0]);
      c.beginPath();
      c.arc(12, 11.8, between(rt, [2.4, 2.6, 5.6, 2.4]), 0, Math.PI * 2);
      c.stroke();
      c.restore();

      // Checkmark tracing cleanly through elbow
      const ct = [0, 180, 420, 820, 940, 1000];
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(ct, [0, 1, 1, 1, 0, 0]);
      c.beginPath();
      c.moveTo(9.0, 12.1);
      c.lineTo(between(ct, [9.0, 11.1, 11.1, 11.1, 11.1, 9.0]), between(ct, [12.1, 14.2, 14.2, 14.2, 14.2, 12.1]));
      c.lineTo(between(ct, [9.0, 11.1, 15.2, 15.2, 15.2, 9.0]), between(ct, [12.1, 14.2, 9.8, 9.8, 9.8, 12.1]));
      c.stroke();
      c.restore();
      return;
    }

    case "memory": {
      // 正在回忆: Steady 3-node constellation with accent signal packet traveling A->B->C->A
      drawLine(c, 7.2, 15.0, 10.8, 7.4);
      drawLine(c, 13.2, 7.4, 16.8, 14.2);
      drawLine(c, 8.2, 16.4, 15.8, 15.8);

      const n1 = [0, 120, 260, 880, 1000];
      const n2 = [0, 260, 380, 560, 1000];
      const n3 = [0, 580, 700, 860, 1000];
      const nodes: [number, number, number[], number[], number[]][] = [
        [12, 5.6, n1, [2.0, 2.55, 2.0, 2.0, 2.5], [0.95, 0.25, 0, 0.9, 0.95]],
        [6.2, 16.6, n2, [1.85, 1.85, 2.55, 1.85, 1.85], [0, 0, 0.95, 0, 0]],
        [17.8, 15.8, n3, [1.85, 1.85, 2.55, 1.85, 1.85], [0, 0, 0.95, 0, 0]],
      ];
      for (const [nx, ny, ts, rs, as] of nodes) {
        c.beginPath();
        c.arc(nx, ny, 1.9, 0, Math.PI * 2);
        c.stroke();
        c.save();
        c.strokeStyle = accent;
        c.globalAlpha = between(ts, as);
        c.beginPath();
        c.arc(nx, ny, between(ts, rs), 0, Math.PI * 2);
        c.stroke();
        c.restore();
      }

      // Gliding accent signal packet along triangle edges
      const pt = [0, 333, 666, 1000];
      c.save();
      c.fillStyle = accent;
      c.beginPath();
      c.arc(
        between(pt, [12.0, 6.2, 17.8, 12.0]),
        between(pt, [5.6, 16.6, 15.8, 5.6]),
        1.35,
        0,
        Math.PI * 2,
      );
      c.fill();
      c.restore();
      return;
    }

    case "note": {
      // 正在记录: Steady dog-ear card with 3 lines drawing sequentially left-to-right
      c.beginPath();
      c.moveTo(6.8, 3);
      c.lineTo(14.5, 3);
      c.lineTo(19.5, 8);
      c.lineTo(19.5, 18.2);
      c.quadraticCurveTo(19.5, 21, 16.7, 21);
      c.lineTo(6.8, 21);
      c.quadraticCurveTo(4, 21, 4, 18.2);
      c.lineTo(4, 5.8);
      c.quadraticCurveTo(4, 3, 6.8, 3);
      c.stroke();
      c.beginPath();
      c.moveTo(14.5, 3);
      c.lineTo(14.5, 8);
      c.lineTo(19.5, 8);
      c.stroke();

      const l1t = [0, 280, 880, 960, 1000];
      const l2t = [0, 280, 560, 880, 960, 1000];
      const l3t = [0, 560, 780, 880, 960, 1000];
      c.save();
      c.globalAlpha = between(l1t, [0, 1, 1, 0, 0]);
      drawLine(c, 7.6, 11.4, between(l1t, [7.6, 15.8, 15.8, 15.8, 7.6]), 11.4);
      c.restore();
      c.save();
      c.globalAlpha = between(l2t, [0, 0, 1, 1, 0, 0]);
      drawLine(c, 7.6, 14.6, between(l2t, [7.6, 7.6, 15.8, 15.8, 15.8, 7.6]), 14.6);
      c.restore();
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(l3t, [0, 0, 1, 1, 0, 0]);
      drawLine(c, 7.6, 17.6, between(l3t, [7.6, 7.6, 12.6, 12.6, 12.6, 7.6]), 17.6);
      c.restore();
      return;
    }

    case "chart": {
      // 数据分析: Steady baseline + 3 out-of-phase rising bars + peak accent dot tracking center bar
      const t = [0, 250, 500, 750, 1000];
      drawLine(c, 4.0, 19.6, 20.0, 19.6);
      drawLine(c, 7.2, 19.6, 7.2, between(t, [13.4, 9.8, 14.2, 11.4, 13.4]));
      c.save();
      c.strokeStyle = accent;
      drawLine(c, 12.0, 19.6, 12.0, between(t, [8.8, 12.8, 7.0, 10.6, 8.8]));
      c.fillStyle = accent;
      c.beginPath();
      c.arc(12.0, between(t, [6.2, 10.2, 4.4, 8.0, 6.2]), 1.15, 0, Math.PI * 2);
      c.fill();
      c.restore();
      drawLine(c, 16.8, 19.6, 16.8, between(t, [11.2, 7.8, 12.4, 8.6, 11.2]));
      return;
    }

    case "checklist": {
      // 整理目标: Steady clipboard + sequential elbow-tracing checkmarks
      drawRoundedBox(c, 4, 3, 16, 18, 3.4);
      drawLine(c, 12.8, 9.2, 16.8, 9.2);
      drawLine(c, 12.8, 15.0, 16.8, 15.0);

      // Subtle guide check outlines
      c.save();
      c.globalAlpha = 0.22;
      c.beginPath();
      c.moveTo(7.0, 9.0); c.lineTo(8.3, 10.3); c.lineTo(10.7, 7.7);
      c.moveTo(7.0, 14.8); c.lineTo(8.3, 16.1); c.lineTo(10.7, 13.5);
      c.stroke();
      c.restore();

      const t1 = [0, 120, 260, 420, 820, 920, 1000];
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(t1, [0, 1, 1, 1, 1, 0, 0]);
      c.beginPath();
      c.moveTo(7.0, 9.0);
      c.lineTo(between(t1, [7.0, 8.3, 8.3, 8.3, 8.3, 8.3, 7.0]), between(t1, [9.0, 10.3, 10.3, 10.3, 10.3, 10.3, 9.0]));
      c.lineTo(between(t1, [7.0, 8.3, 10.7, 10.7, 10.7, 10.7, 7.0]), between(t1, [9.0, 10.3, 7.7, 7.7, 7.7, 7.7, 9.0]));
      c.stroke();
      c.restore();

      const t2 = [0, 380, 500, 660, 820, 920, 1000];
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(t2, [0, 0, 1, 1, 1, 0, 0]);
      c.beginPath();
      c.moveTo(7.0, 14.8);
      c.lineTo(between(t2, [7.0, 7.0, 8.3, 8.3, 8.3, 8.3, 7.0]), between(t2, [14.8, 14.8, 16.1, 16.1, 16.1, 16.1, 14.8]));
      c.lineTo(between(t2, [7.0, 7.0, 8.3, 10.7, 10.7, 10.7, 7.0]), between(t2, [14.8, 14.8, 16.1, 13.5, 13.5, 13.5, 14.8]));
      c.stroke();
      c.restore();
      return;
    }

    case "compare": {
      // 对比方案: Upright dual cards alternately lifting, scaling & highlighting in accent (zero tilt)
      const lt = [0, 140, 360, 500, 1000];
      const rt = [0, 500, 640, 860, 1000];

      // Left card
      c.save();
      c.translate(6.9, between(lt, [12.0, 11.2, 11.2, 12.0, 12.0]));
      const ls = between(lt, [1.0, 1.045, 1.045, 1.0, 1.0]);
      c.scale(ls, ls);
      c.translate(-6.9, -12.0);
      drawRoundedBox(c, 2.8, 5, 8.2, 14, 2.3);
      drawLine(c, 5.2, 9.5, 8.6, 9.5);
      drawLine(c, 5.2, 13.2, 8.0, 13.2);
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(lt, [0, 1, 1, 0, 0]);
      drawRoundedBox(c, 2.8, 5, 8.2, 14, 2.3);
      drawLine(c, 5.2, 9.5, 8.6, 9.5);
      drawLine(c, 5.2, 13.2, 8.0, 13.2);
      c.restore();
      c.restore();

      // Right card
      c.save();
      c.translate(17.1, between(rt, [12.0, 12.0, 11.2, 11.2, 12.0]));
      const rs = between(rt, [1.0, 1.0, 1.045, 1.045, 1.0]);
      c.scale(rs, rs);
      c.translate(-17.1, -12.0);
      drawRoundedBox(c, 13.0, 5, 8.2, 14, 2.3);
      drawLine(c, 15.4, 9.5, 18.8, 9.5);
      drawLine(c, 15.4, 13.2, 18.8, 13.2);
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(rt, [0, 0, 1, 1, 0]);
      drawRoundedBox(c, 13.0, 5, 8.2, 14, 2.3);
      drawLine(c, 15.4, 9.5, 18.8, 9.5);
      drawLine(c, 15.4, 13.2, 18.8, 13.2);
      c.restore();
      c.restore();
      return;
    }

    case "pause": {
      // 已暂停: Steady ring + alternating elastic stretch bars + breathing top rim accent arc
      const t = [0, 250, 500, 750, 1000];
      c.beginPath();
      c.arc(12, 12, 8.8, 0, Math.PI * 2);
      c.stroke();

      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(t, [0.25, 0.9, 1, 0.6, 0.25]);
      c.beginPath();
      c.arc(12, 12, 8.8, -Math.PI * 0.72, -Math.PI * 0.28);
      c.stroke();
      c.restore();

      drawLine(
        c,
        9.6,
        between(t, [8.4, 10.0, 8.4, 9.6, 8.4]),
        9.6,
        between(t, [15.6, 14.0, 15.6, 14.4, 15.6]),
      );
      drawLine(
        c,
        14.4,
        between(t, [10.0, 8.4, 10.0, 8.8, 10.0]),
        14.4,
        between(t, [14.0, 15.6, 14.0, 15.2, 14.0]),
      );
      return;
    }

    case "alert": {
      // 需要留意: Steady caution triangle + bouncing ! + 2 concentric alert wave arcs above apex
      const bt = [0, 140, 280, 420, 1000];
      const w1 = [0, 550, 600, 1000];
      const w2 = [0, 300, 850, 900, 1000];

      // Two concentric alert wave arcs above apex (inside 26x26 padded box)
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(w1, [0.9, 0, 0, 0]);
      c.beginPath();
      c.arc(12, 4.6, between(w1, [2.0, 4.4, 2.0, 2.0]), -Math.PI * 0.78, -Math.PI * 0.22);
      c.stroke();
      c.restore();
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(w2, [0, 0.9, 0, 0, 0]);
      c.beginPath();
      c.arc(12, 4.6, between(w2, [2.0, 2.0, 4.4, 2.0, 2.0]), -Math.PI * 0.78, -Math.PI * 0.22);
      c.stroke();
      c.restore();

      // Steady triangle shifted +1px down for clean headroom
      c.beginPath();
      c.moveTo(10.6, 6.2);
      c.lineTo(3.6, 18.2);
      c.quadraticCurveTo(2.6, 20.0, 4.8, 20.0);
      c.lineTo(19.2, 20.0);
      c.quadraticCurveTo(21.4, 20.0, 20.4, 18.2);
      c.lineTo(13.4, 6.2);
      c.quadraticCurveTo(12.0, 4.0, 10.6, 6.2);
      c.closePath();
      c.stroke();

      // Bouncing ! stem and dot
      c.save();
      c.strokeStyle = accent;
      c.fillStyle = accent;
      drawLine(c, 12, between(bt, [10.0, 8.9, 10.0, 9.4, 10.0]), 12, between(bt, [14.0, 12.9, 14.0, 13.4, 14.0]));
      c.beginPath();
      c.arc(12, between(bt, [16.8, 16.2, 16.8, 16.5, 16.8]), 0.95, 0, Math.PI * 2);
      c.fill();
      c.restore();
      return;
    }

    case "calendar": {
      // 定时计划: Steady frame + rings with accent date dot hopping across 3 cells
      drawRoundedBox(c, 3.2, 4.8, 17.6, 15.8, 3.0);
      drawLine(c, 3.2, 9.6, 20.8, 9.6);
      drawLine(c, 8.0, 2.6, 8.0, 6.0);
      drawLine(c, 16.0, 2.6, 16.0, 6.0);

      // Subtle guide date dots
      c.save();
      c.globalAlpha = 0.25;
      for (const gx of [8.4, 12.0, 15.6]) {
        c.beginPath();
        c.arc(gx, 14.8, 1.0, 0, Math.PI * 2);
        c.fill();
      }
      c.restore();

      // Hopping accent date dot across cells (8.4 -> 12.0 -> 15.6 -> 8.4)
      const ht = [0, 165, 330, 495, 660, 830, 1000];
      c.save();
      c.fillStyle = accent;
      c.beginPath();
      c.arc(
        between(ht, [8.4, 10.2, 12.0, 13.8, 15.6, 12.0, 8.4]),
        between(ht, [14.8, 12.8, 14.8, 12.8, 14.8, 12.4, 14.8]),
        between(ht, [1.55, 1.75, 1.55, 1.75, 1.85, 1.65, 1.55]),
        0,
        Math.PI * 2,
      );
      c.fill();
      c.restore();
      return;
    }

    // =========================================================================
    // NEW 15 PERSONAL-AGENT SCENARIO ICONS
    // =========================================================================
    case "voice": {
      const xs = [4.4, 8.2, 12.0, 15.8, 19.6];
      const topWaves: [number[], number[]][] = [
        [[0, 250, 500, 750, 1000], [9.8, 7.6, 10.4, 8.8, 9.8]],
        [[0, 250, 500, 750, 1000], [7.2, 9.8, 6.2, 9.2, 7.2]],
        [[0, 250, 500, 750, 1000], [4.8, 8.0, 4.4, 7.8, 4.8]],
        [[0, 250, 500, 750, 1000], [8.2, 6.0, 9.6, 6.6, 8.2]],
        [[0, 250, 500, 750, 1000], [10.0, 8.6, 9.4, 7.8, 10.0]],
      ];
      const botWaves: [number[], number[]][] = [
        [[0, 250, 500, 750, 1000], [14.2, 16.4, 13.6, 15.2, 14.2]],
        [[0, 250, 500, 750, 1000], [16.8, 14.2, 17.8, 14.8, 16.8]],
        [[0, 250, 500, 750, 1000], [19.2, 16.0, 19.6, 16.2, 19.2]],
        [[0, 250, 500, 750, 1000], [15.8, 18.0, 14.4, 17.4, 15.8]],
        [[0, 250, 500, 750, 1000], [14.0, 15.4, 14.6, 16.2, 14.0]],
      ];
      for (let i = 0; i < 5; i++) {
        c.save();
        if (i === 2) c.strokeStyle = accent;
        drawLine(c, xs[i], between(topWaves[i][0], topWaves[i][1]), xs[i], between(botWaves[i][0], botWaves[i][1]));
        c.restore();
      }
      return;
    }

    case "code_diff": {
      const t = [0, 300, 620, 1000];
      c.save();
      c.translate(between(t, [0, -1.1, 0.4, 0]), 0);
      c.beginPath();
      c.moveTo(8.0, 7.6);
      c.lineTo(3.6, 12.0);
      c.lineTo(8.0, 16.4);
      c.stroke();
      c.restore();
      c.save();
      c.translate(between(t, [0, 1.1, -0.4, 0]), 0);
      c.beginPath();
      c.moveTo(16.0, 7.6);
      c.lineTo(20.4, 12.0);
      c.lineTo(16.0, 16.4);
      c.stroke();
      c.restore();
      c.save();
      c.translate(12, 12);
      c.rotate(between(t, [0, 0.14, -0.08, 0]));
      c.strokeStyle = accent;
      drawLine(c, 1.9, -6.2, -1.9, 6.2);
      c.restore();
      return;
    }

    case "bug_fix": {
      const t = [0, 500, 1000];
      drawRoundedBox(c, 7.6, 8.2, 8.8, 11.2, 4.4);
      drawLine(c, 9.8, 8.2, 8.2, 5.2);
      drawLine(c, 14.2, 8.2, 15.8, 5.2);
      drawLine(c, 7.6, 12.0, 4.2, 11.4);
      drawLine(c, 16.4, 12.0, 19.8, 11.4);
      drawLine(c, 7.6, 15.8, 4.4, 17.0);
      drawLine(c, 16.4, 15.8, 19.6, 17.0);
      c.save();
      c.strokeStyle = accent;
      const ly = between(t, [7.2, 19.2, 7.2]);
      drawLine(c, 5.6, ly, 18.4, ly);
      c.restore();
      return;
    }

    case "git_branch": {
      const t = [0, 500, 1000];
      drawLine(c, 7.2, 7.6, 7.2, 16.4);
      c.beginPath();
      c.arc(7.2, 5.6, 2.0, 0, Math.PI * 2);
      c.stroke();
      c.beginPath();
      c.arc(7.2, 18.4, 2.0, 0, Math.PI * 2);
      c.stroke();
      c.beginPath();
      c.arc(16.8, 7.4, 2.0, 0, Math.PI * 2);
      c.stroke();
      c.beginPath();
      c.moveTo(16.8, 9.4);
      c.bezierCurveTo(16.8, 14.6, 7.2, 12.6, 7.2, 16.4);
      c.stroke();
      const mt = [0, 260, 540, 820, 1000];
      c.save();
      c.fillStyle = accent;
      c.globalAlpha = between(mt, [0.95, 1, 1, 0.25, 0.95]);
      c.beginPath();
      c.arc(
        between(mt, [16.8, 15.2, 11.4, 7.2, 16.8]),
        between(mt, [7.4, 11.4, 13.8, 18.4, 7.4]),
        between(t, [1.35, 1.85, 1.35]),
        0,
        Math.PI * 2,
      );
      c.fill();
      c.restore();
      return;
    }

    case "deploy": {
      const t = [0, 350, 680, 1000];
      c.save();
      c.translate(0, between(t, [0, -1.7, -0.6, 0]));
      c.beginPath();
      c.moveTo(12, 3.2);
      c.quadraticCurveTo(16.2, 6.8, 16.2, 13.2);
      c.lineTo(14.8, 16.8);
      c.lineTo(9.2, 16.8);
      c.lineTo(7.8, 13.2);
      c.quadraticCurveTo(7.8, 6.8, 12, 3.2);
      c.closePath();
      c.stroke();
      c.beginPath();
      c.moveTo(8.0, 13.0);
      c.lineTo(5.0, 16.2);
      c.lineTo(8.6, 15.8);
      c.moveTo(16.0, 13.0);
      c.lineTo(19.0, 16.2);
      c.lineTo(15.4, 15.8);
      c.stroke();
      c.beginPath();
      c.arc(12, 9.6, 1.4, 0, Math.PI * 2);
      c.stroke();
      c.save();
      c.strokeStyle = accent;
      c.globalAlpha = between(t, [0.55, 1, 0.7, 0.55]);
      drawLine(c, 10.2, 18.6, 10.2, between(t, [20.4, 22.0, 20.8, 20.4]));
      drawLine(c, 13.8, 18.6, 13.8, between(t, [20.8, 22.0, 20.2, 20.8]));
      c.restore();
      c.restore();
      return;
    }

    case "web_browse": {
      const t = [0, 500, 1000];
      c.beginPath();
      c.arc(12, 12, 8.8, 0, Math.PI * 2);
      c.stroke();
      drawLine(c, 3.4, 12, 20.6, 12);
      c.save();
      c.beginPath();
      c.ellipse(12, 12, between(t, [3.2, 6.2, 3.2]), 8.8, 0, 0, Math.PI * 2);
      c.stroke();
      c.restore();
      c.save();
      c.strokeStyle = accent;
      c.beginPath();
      c.ellipse(12, 12, between(t, [6.8, 2.2, 6.8]), 8.8, 0, 0, Math.PI * 2);
      c.stroke();
      c.restore();
      return;
    }

    case "download": {
      const t = [0, 320, 520, 740, 1000];
      c.save();
      c.translate(0, between(t, [0, 0, 0.9, 0, 0]));
      c.beginPath();
      c.moveTo(4.0, 14.8);
      c.lineTo(4.0, 17.8);
      c.quadraticCurveTo(4.0, 20.0, 6.2, 20.0);
      c.lineTo(17.8, 20.0);
      c.quadraticCurveTo(20.0, 20.0, 20.0, 17.8);
      c.lineTo(20.0, 14.8);
      c.stroke();
      c.restore();
      c.save();
      c.strokeStyle = accent;
      c.translate(0, between(t, [-1.4, 1.4, 2.0, -0.8, -1.4]));
      drawLine(c, 12, 4.2, 12, 13.8);
      c.beginPath();
      c.moveTo(8.0, 10.0);
      c.lineTo(12, 14.0);
      c.lineTo(16.0, 10.0);
      c.stroke();
      c.restore();
      return;
    }

    case "upload": {
      const t = [0, 320, 580, 820, 1000];
      c.beginPath();
      c.moveTo(4.0, 14.8);
      c.lineTo(4.0, 17.8);
      c.quadraticCurveTo(4.0, 20.0, 6.2, 20.0);
      c.lineTo(17.8, 20.0);
      c.quadraticCurveTo(20.0, 20.0, 20.0, 17.8);
      c.lineTo(20.0, 14.8);
      c.stroke();
      c.save();
      c.strokeStyle = accent;
      c.translate(0, between(t, [1.2, -1.8, -2.2, 0.6, 1.2]));
      drawLine(c, 12, 14.4, 12, 5.2);
      c.beginPath();
      c.moveTo(8.0, 9.0);
      c.lineTo(12, 5.0);
      c.lineTo(16.0, 9.0);
      c.stroke();
      c.restore();
      return;
    }

    case "folder_scan": {
      const t = [0, 500, 1000];
      c.beginPath();
      c.moveTo(3.0, 8.2);
      c.quadraticCurveTo(3.0, 5.6, 5.6, 5.6);
      c.lineTo(9.4, 5.6);
      c.lineTo(11.6, 7.8);
      c.lineTo(18.4, 7.8);
      c.quadraticCurveTo(21.0, 7.8, 21.0, 10.4);
      c.lineTo(21.0, 17.2);
      c.quadraticCurveTo(21.0, 19.8, 18.4, 19.8);
      c.lineTo(5.6, 19.8);
      c.quadraticCurveTo(3.0, 19.8, 3.0, 17.2);
      c.closePath();
      c.stroke();
      c.save();
      c.strokeStyle = accent;
      const sy = between(t, [10.8, 17.4, 10.8]);
      drawLine(c, 5.6, sy, 18.4, sy);
      c.restore();
      return;
    }

    case "image_gen": {
      const t = [0, 500, 1000];
      drawRoundedBox(c, 3.0, 4.0, 18.0, 16.0, 3.2);
      c.beginPath();
      c.moveTo(5.2, 17.2);
      c.lineTo(9.8, 12.2);
      c.lineTo(13.2, 15.6);
      c.lineTo(16.0, 13.0);
      c.lineTo(18.8, 17.2);
      c.stroke();
      c.save();
      c.translate(15.6, 8.4);
      const sc = between(t, [0.85, 1.22, 0.85]);
      c.scale(sc, sc);
      c.strokeStyle = accent;
      drawLine(c, -2.0, 0, 2.0, 0);
      drawLine(c, 0, -2.0, 0, 2.0);
      c.restore();
      return;
    }

    case "translate": {
      const t = [0, 500, 1000];
      c.save();
      c.translate(between(t, [0, 1.2, 0]), 0);
      c.beginPath();
      c.moveTo(4.2, 9.2);
      c.lineTo(19.2, 9.2);
      c.moveTo(15.8, 5.8);
      c.lineTo(19.2, 9.2);
      c.lineTo(15.8, 12.6);
      c.stroke();
      c.restore();
      c.save();
      c.strokeStyle = accent;
      c.translate(between(t, [0, -1.2, 0]), 0);
      c.beginPath();
      c.moveTo(19.8, 15.0);
      c.lineTo(4.8, 15.0);
      c.moveTo(8.2, 11.6);
      c.lineTo(4.8, 15.0);
      c.lineTo(8.2, 18.4);
      c.stroke();
      c.restore();
      return;
    }

    case "link_mcp": {
      const t = [0, 420, 620, 1000];
      c.save();
      c.translate(12, 12);
      c.rotate(-Math.PI / 4);
      c.save();
      c.translate(between(t, [-1.4, 0, 0, -1.4]), 0);
      drawRoundedBox(c, -9.2, -3.4, 8.6, 6.8, 3.4);
      c.restore();
      c.save();
      c.translate(between(t, [1.4, 0, 0, 1.4]), 0);
      drawRoundedBox(c, 0.6, -3.4, 8.6, 6.8, 3.4);
      c.restore();
      c.save();
      c.fillStyle = accent;
      c.globalAlpha = between(t, [0.35, 1, 1, 0.35]);
      c.beginPath();
      c.arc(0, 0, between(t, [1.0, 1.6, 1.5, 1.0]), 0, Math.PI * 2);
      c.fill();
      c.restore();
      c.restore();
      return;
    }

    case "swarm": {
      c.save();
      c.translate(12, 12);
      c.save();
      c.rotate(between([0, 1000], [0, Math.PI * 2]));
      const angles = [-Math.PI / 2, Math.PI / 6, (5 * Math.PI) / 6];
      for (const a of angles) {
        const sx = Math.cos(a) * 7.6;
        const sy = Math.sin(a) * 7.6;
        c.save();
        c.globalAlpha = 0.45;
        drawLine(c, Math.cos(a) * 2.5, Math.sin(a) * 2.5, Math.cos(a) * 5.6, Math.sin(a) * 5.6);
        c.restore();
        c.beginPath();
        c.arc(sx, sy, 2.0, 0, Math.PI * 2);
        c.stroke();
      }
      c.restore();
      c.fillStyle = accent;
      c.beginPath();
      c.arc(0, 0, 2.35, 0, Math.PI * 2);
      c.fill();
      c.restore();
      return;
    }

    case "compress": {
      const t = [0, 420, 660, 1000];
      c.save();
      c.translate(0, between(t, [0, 1.4, 1.4, 0]));
      drawLine(c, 12, 2.8, 12, 7.6);
      c.beginPath();
      c.moveTo(9.2, 5.2);
      c.lineTo(12, 8.0);
      c.lineTo(14.8, 5.2);
      c.stroke();
      c.restore();
      c.save();
      c.translate(0, between(t, [0, -1.4, -1.4, 0]));
      drawLine(c, 12, 21.2, 12, 16.4);
      c.beginPath();
      c.moveTo(9.2, 18.8);
      c.lineTo(12, 16.0);
      c.lineTo(14.8, 18.8);
      c.stroke();
      c.restore();
      c.save();
      c.strokeStyle = accent;
      drawLine(c, 5.2, between(t, [10.4, 11.2, 11.2, 10.4]), 18.8, between(t, [10.4, 11.2, 11.2, 10.4]));
      drawLine(c, 5.2, between(t, [13.6, 12.8, 12.8, 13.6]), 18.8, between(t, [13.6, 12.8, 12.8, 13.6]));
      c.restore();
      return;
    }

    case "qr_scan": {
      const t = [0, 500, 1000];
      c.beginPath();
      c.moveTo(3.5, 8.0); c.lineTo(3.5, 5.2); c.quadraticCurveTo(3.5, 3.5, 5.2, 3.5); c.lineTo(8.0, 3.5);
      c.moveTo(16.0, 3.5); c.lineTo(18.8, 3.5); c.quadraticCurveTo(20.5, 3.5, 20.5, 5.2); c.lineTo(20.5, 8.0);
      c.moveTo(3.5, 16.0); c.lineTo(3.5, 18.8); c.quadraticCurveTo(3.5, 20.5, 5.2, 20.5); c.lineTo(8.0, 20.5);
      c.moveTo(16.0, 20.5); c.lineTo(18.8, 20.5); c.quadraticCurveTo(20.5, 20.5, 20.5, 18.8); c.lineTo(20.5, 16.0);
      c.stroke();
      c.beginPath(); c.rect(7.6, 7.6, 3.2, 3.2); c.stroke();
      c.beginPath(); c.rect(13.2, 7.6, 3.2, 3.2); c.stroke();
      c.beginPath(); c.rect(7.6, 13.2, 3.2, 3.2); c.stroke();
      c.beginPath(); c.arc(14.8, 14.8, 1.35, 0, Math.PI * 2); c.fill();
      c.save();
      c.strokeStyle = accent;
      const ly = between(t, [6.2, 17.8, 6.2]);
      drawLine(c, 5.2, ly, 18.8, ly);
      c.restore();
      return;
    }
  }
}

export function ActivityGlyph(props: {
  icon: ActivityIconName;
  size: number;
  phase: AnimatedNode;
  color?: string;
  accent?: string;
  strokeWidth?: number;
  testID?: string;
  accessibilityLabel?: string;
}) {
  const between: BetweenFn = (inputRange, outputRange) =>
    props.phase.interpolate({ inputRange, outputRange });

  const draw = (c: CanvasRenderingContext2D, size: { width: number }) => {
    const unit = size.width / 26;
    c.scale(unit, unit);
    c.translate(1, 1);
    renderActivityGlyph(c, props.icon, between, {
      color: props.color,
      accent: props.accent,
      strokeWidth: props.strokeWidth,
    });
  };

  const canvas = <Canvas draw={draw} style={{ width: props.size, height: props.size, pointerEvents: "none" }} />;
  if (props.testID || props.accessibilityLabel) {
    return (
      <View
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel ?? ACTIVITY_META[props.icon].label}
        style={{ width: props.size, height: props.size }}
      >
        {canvas}
      </View>
    );
  }
  return canvas;
}
