import type { AccountQuotaView, ChatMessage } from "../types/index.ts";

let seq = 0;

export function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${++seq}`;
}

export function makeIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // ignore
  }
  return `idem_${Date.now()}_${++seq}_${Math.random().toString(36).slice(2, 8)}`;
}

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

export function formatTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

export function formatThreadDate(ms: number): string {
  const age = Date.now() - ms;
  if (age < 60_000) return "刚刚";
  if (age < 3_600_000) return `${Math.floor(age / 60_000)} 分钟前`;
  const d = new Date(ms);
  if (d.toDateString() === new Date().toDateString()) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  if (age < 7 * 86_400_000) return `周${"日一二三四五六"[d.getDay()]}`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatShortQuota(quota?: AccountQuotaView | null): string {
  if (!quota) return "已登录";
  if (quota.unlimited) return "无限额度";
  if (
    (quota.remainingUsdMicros != null && quota.remainingUsdMicros <= 0) ||
    (quota.tokenRemaining != null && quota.tokenRemaining <= 0) ||
    (quota.remainingPercent != null && quota.remainingPercent <= 0)
  ) {
    return "余 0";
  }
  if (quota.remainingUsdMicros != null) {
    return `余 $${(Math.max(0, quota.remainingUsdMicros) / 1_000_000).toFixed(2)}`;
  }
  if (quota.tokenRemaining == null && quota.tokenLimit == null) return "云端托管";
  const val = Math.max(0, quota.tokenRemaining ?? quota.tokenLimit ?? 0);
  if (val >= 1_000_000) return `余 ${(val / 1_000_000).toFixed(1)}M`;
  if (val >= 1_000) return `余 ${Math.round(val / 1_000)}K`;
  return `余 ${val}`;
}

export function formatQuotaSummary(quota?: AccountQuotaView | null): string {
  if (!quota) return "已连接托管账号";
  if (quota.unlimited) return `不限额度 · 已用 ${quota.tokenUsed} tokens`;
  const parts: string[] = [];
  if (quota.tokenLimit != null) {
    parts.push(`剩余 ${Math.max(0, quota.tokenRemaining ?? quota.tokenLimit - quota.tokenUsed)} / ${quota.tokenLimit} tokens`);
  }
  if (quota.budgetUsdMicros != null) {
    const rem = Math.max(0, quota.remainingUsdMicros ?? quota.budgetUsdMicros - (quota.spentUsdMicros ?? 0));
    parts.push(`预算 $${(rem / 1_000_000).toFixed(2)} / $${(quota.budgetUsdMicros / 1_000_000).toFixed(2)}`);
  }
  return parts.length ? parts.join(" · ") : `已用 ${quota.tokenUsed} tokens`;
}

export function messageSummary(msg: ChatMessage): string {
  const parts = msg.blocks
    .map((b) => {
      if (b.type === "text") return b.markdown;
      if (b.type === "table") return [b.title, b.headers.join(" "), ...b.rows.map((r) => r.join(" "))].filter(Boolean).join("\n");
      if (b.type === "artifact" || b.type === "video") return b.title ?? "文件";
      if (b.type === "tool_capsule") return b.label;
      if (b.type === "image") return b.alt ?? "图片";
      if (b.type === "decision_ref") return "待确认事项";
      return "";
    })
    .filter(Boolean);
  return parts.join("\n").trim() || msg.attachments?.map((a) => a.name).join("、") || "消息";
}

export function exportCsv(filename: string, headers: string[], rows: string[][]): void {
  const escape = (s: string) => `"${(/^[\t\r=+@-]/.test(s) ? "'" : "") + s.replace(/"/g, '""')}"`;
  const csv = "\uFEFF" + [headers, ...rows].map((r) => r.map(escape).join(",")).join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  let revoked = false;
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
    a.click();
  } catch (err) {
    URL.revokeObjectURL(url);
    revoked = true;
    throw err;
  } finally {
    if (!revoked) {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
}

export function isReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export function normalizeServerUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function isSafeHttpUrl(url: string): boolean {
  const trimmed = String(url ?? "").trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || /^\/\//.test(trimmed)) {
    return false;
  }
  try {
    const fallbackOrigin =
      typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
        ? window.location.origin
        : "http://localhost";
    const u = new URL(trimmed, fallbackOrigin);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function isSafeResourceUrl(url: string, allowImageDataUrl = false): boolean {
  const trimmed = String(url ?? "").trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || /^\/\//.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:text/html") ||
    lower.startsWith("data:image/svg+xml")
  ) {
    return false;
  }
  if (trimmed.startsWith("/")) return true;
  if (/^blob:(https?:\/\/|null)/i.test(trimmed)) return true;
  if (lower.startsWith("data:")) {
    if (!allowImageDataUrl) return false;
    return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed);
  }
  return isSafeHttpUrl(trimmed);
}

export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}
