import type { Schedule, ScheduleKind, TodoItem } from "../types/index.ts";

export type GoalEntry = TodoItem | Schedule;

export function isScheduleGoal(goal: GoalEntry): goal is Schedule {
  return "kind" in goal;
}

export function isTodoDone(todo: TodoItem): boolean {
  return todo.status ? todo.status === "done" : Boolean(todo.completed);
}

export function isGoalFinished(goal: GoalEntry): boolean {
  return isScheduleGoal(goal) ? goal.status === "completed" : isTodoDone(goal);
}

export function goalSummary(goal: GoalEntry): string {
  if (!isScheduleGoal(goal)) {
    if (isTodoDone(goal)) return "已完成";
    if (goal.status === "snoozed") return "已延后";
    if (goal.status === "dropped") return "已放弃";
    return goal.note || goal.notes || "个人目标";
  }
  const labels: Record<ScheduleKind, string> = {
    once: "单次",
    daily: "每天",
    weekdays: "工作日",
    weekly: "每周",
    monthly: "每月",
    cron: "Cron",
  };
  const status = goal.status === "active" ? "运行中" : goal.status === "paused" ? "已暂停" : "已完成";
  return `${labels[goal.kind] ?? goal.kind} · ${goal.expression} · ${status}`;
}

export function computeNextRunAt(
  kind: ScheduleKind,
  expression: string,
  nowMs = Date.now(),
  timezone = "Asia/Shanghai",
): number | null {
  const expr = expression.trim();
  if (!expr) return null;
  if (kind === "once") {
    const parsed = Date.parse(expr);
    return Number.isFinite(parsed) && parsed > nowMs ? parsed : null;
  }
  const hm = expr.match(/(\d{1,2}):(\d{2})/);
  if (!hm) return nowMs + 86_400_000;
  const hour = Math.max(0, Math.min(23, Number(hm[1])));
  const minute = Math.max(0, Math.min(59, Number(hm[2])));

  // Offset-aware approximation (Asia/Shanghai is UTC+8 without DST)
  const offsetMin = timezone === "UTC" ? 0 : 8 * 60;
  const shiftedNow = new Date(nowMs + offsetMin * 60_000);
  const candidate = new Date(shiftedNow);
  candidate.setUTCHours(hour, minute, 0, 0);
  if (candidate.getTime() <= shiftedNow.getTime()) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  if (kind === "weekdays") {
    while (candidate.getUTCDay() === 0 || candidate.getUTCDay() === 6) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
    }
  }
  return candidate.getTime() - offsetMin * 60_000;
}
