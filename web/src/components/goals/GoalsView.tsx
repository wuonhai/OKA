import React, { useEffect, useState } from "react";
import { ModalShell, Pill, RoundButton, Switch, TrackingPulse } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { GlassSelect } from "../../design/Select.tsx";
import { goalSummary, isTodoDone } from "../../lib/goals.ts";
import { cn, formatTime } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import {
  api,
  createSchedule,
  createTodo,
  createWatcher,
  deleteSchedule,
  deleteTodo,
  deleteWatcher,
  loadScheduleRuns,
  loadWatcherHistory,
  updateSchedule,
  updateTodo,
  updateWatcher,
} from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast, uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";
import type { Schedule, ScheduleKind, TodoItem, WatcherItem } from "../../types/index.ts";

const TIME_SLOT_OPTIONS = Array.from({ length: 48 }, (_, i) => {
  const hh = String(Math.floor(i / 2)).padStart(2, "0");
  const mm = i % 2 === 0 ? "00" : "30";
  const val = `${hh}:${mm}`;
  return { value: val, label: val };
});

export function formatScheduleOutcome(outcome?: string): string {
  if (outcome === "skipped_quiet_hours") return "静默时段跳过";
  if (outcome === "queued_busy") return "主会话忙，已排队";
  return outcome || "ok";
}

function getConnectedImLabels(channels: Array<{ provider?: string; id: string; connected?: boolean; status?: string; boundExternalId?: string }>): string[] {
  const names = new Set<string>();
  for (const c of channels) {
    if (c.connected || c.status === "online" || c.status === "bound" || c.boundExternalId) {
      const id = (c.provider || c.id).toLowerCase();
      if (id.includes("wechat") || id.includes("wx")) names.add("微信");
      else if (id.includes("feishu") || id.includes("lark")) names.add("飞书");
    }
  }
  return Array.from(names);
}

const WATCHER_SOURCES = [
  { id: "http", label: "HTTP 轮询" },
  { id: "web_socket", label: "WebSocket" },
  { id: "sse", label: "SSE 流" },
  { id: "webhook", label: "Webhook" },
  { id: "filesystem", label: "本地文件" },
  { id: "browser_cdp", label: "浏览器 CDP" },
] as const;

export function GoalsView({ initialTab = "goals" }: { initialTab?: "goals" | "schedules" | "watchers" }) {
  const ws = useStore(workspaceStore);
  const channels = useStore(settingsStore, (s) => s.channels);
  const connectedImNames = getConnectedImLabels(channels);
  const splitOpen = useStore(uiStore, (s) => s.splitOpen);
  const viewportWidth = useStore(uiStore, (s) => s.viewportWidth);
  const [tab, setTab] = useState<"goals" | "schedules" | "watchers">(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Todo state
  const [todoTitle, setTodoTitle] = useState("");
  const [subParent, setSubParent] = useState<string | null>(null);
  const [editingTodo, setEditingTodo] = useState<TodoItem | null>(null);

  // Schedule state
  const [schTitle, setSchTitle] = useState("");
  const [schPrompt, setSchPrompt] = useState("");
  const [schKind, setSchKind] = useState<ScheduleKind>("daily");
  const [schExpr, setSchExpr] = useState("09:00");
  const [schActiveHoursEnabled, setSchActiveHoursEnabled] = useState(false);
  const [schStart, setSchStart] = useState("08:00");
  const [schEnd, setSchEnd] = useState("22:00");
  const [schAutoDeliverIm, setSchAutoDeliverIm] = useState(true);
  const [expandedSch, setExpandedSch] = useState<string | null>(null);
  const [editingSch, setEditingSch] = useState<Schedule | null>(null);

  // Watcher state
  const [wTitle, setWTitle] = useState("");
  const [wSource, setWSource] = useState<string>("http");
  const [wTarget, setWTarget] = useState("");
  const [wCond, setWCond] = useState("");
  const [wCooldown, setWCooldown] = useState("60");
  const [expandedW, setExpandedW] = useState<string | null>(null);
  const [editingW, setEditingW] = useState<WatcherItem | null>(null);

  // Unified delete alertdialog
  const [pendingDelete, setPendingDelete] = useState<{ kind: "todo" | "schedule" | "watcher"; id: string; title: string } | null>(null);

  const rootTodos = ws.todos.filter((t) => !t.parentId);

  const confirmDelete = () => {
    if (!pendingDelete) return;
    const { kind, id } = pendingDelete;
    setPendingDelete(null);
    if (kind === "todo") void deleteTodo(id);
    else if (kind === "schedule") void deleteSchedule(id);
    else void deleteWatcher(id);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-6 py-4">
        <h1 className="text-lg font-bold text-foreground">目标与自动化</h1>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-full bg-muted p-1">
            {([
              ["goals", "个人目标"],
              ["schedules", "定时计划"],
              ["watchers", "实时监听"],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={cn(
                  "cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition",
                  tab === id ? "bg-card text-foreground shadow-xs" : "text-muted-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {viewportWidth >= 980 ? (
            <Pill
              label={splitOpen ? "退出分屏" : "分屏对话"}
              icon="sidebar"
              onClick={() => uiStore.setState((p) => ({ splitOpen: !p.splitOpen }))}
            />
          ) : null}
        </div>
      </div>

      <div className="oka-thin-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-5">
        {tab === "goals" ? (
          <div className="animate-panel-in mx-auto flex w-full max-w-[760px] flex-col gap-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!todoTitle.trim()) return;
                void createTodo({ title: todoTitle.trim(), parentId: subParent ?? undefined });
                setTodoTitle("");
                setSubParent(null);
              }}
              className="flex items-center gap-2 rounded-2xl border border-border bg-card p-2"
            >
              <input
                value={todoTitle}
                onChange={(e) => setTodoTitle(e.target.value)}
                placeholder={subParent ? "添加子目标…" : "添加一个新的个人目标…"}
                className="h-9 flex-1 bg-transparent px-2 text-sm text-foreground outline-none"
              />
              {subParent ? (
                <Pill label="取消子级" onClick={() => setSubParent(null)} />
              ) : null}
              <Pill type="submit" primary label="添加" />
            </form>

            <div className="flex flex-col gap-2">
              {rootTodos.map((todo) => {
                const done = isTodoDone(todo);
                const subs = ws.todos.filter((s) => s.parentId === todo.id);
                return (
                  <div key={todo.id} className="rounded-2xl border border-border bg-card p-3.5">
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        aria-label={done ? `标记未完成 ${todo.title}` : `标记完成 ${todo.title}`}
                        onClick={() => void updateTodo(todo.id, { status: done ? "open" : "done" })}
                        className={cn(
                          "flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md border transition",
                          done ? "border-primary bg-primary text-white" : "border-border",
                        )}
                      >
                        {done ? <Icon name="check" size={12} strokeWidth={2.8} /> : null}
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className={cn("text-sm font-medium", done && "line-through opacity-55")}>
                          {todo.title}
                        </div>
                        <div className="text-xs text-muted-foreground">{goalSummary(todo)}</div>
                      </div>
                      <Pill label="编辑" onClick={() => setEditingTodo(todo)} />
                      <Pill label="子目标" onClick={() => setSubParent(todo.id)} />
                      <button
                        type="button"
                        aria-label="删除目标"
                        onClick={() => setPendingDelete({ kind: "todo", id: todo.id, title: todo.title })}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive"
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                    {subs.length ? (
                      <div className="mt-2.5 flex flex-col gap-1.5 border-l-2 border-border pl-4">
                        {subs.map((sub) => {
                          const subDone = isTodoDone(sub);
                          return (
                            <div key={sub.id} className="flex items-center gap-2 text-xs">
                              <button
                                type="button"
                                onClick={() => void updateTodo(sub.id, { status: subDone ? "open" : "done" })}
                                className={cn(
                                  "flex size-4 shrink-0 cursor-pointer items-center justify-center rounded border",
                                  subDone ? "border-primary bg-primary text-white" : "border-border",
                                )}
                              >
                                {subDone ? <Icon name="check" size={10} /> : null}
                              </button>
                              <span className={cn("flex-1", subDone && "line-through opacity-55")}>{sub.title}</span>
                              <button
                                type="button"
                                aria-label={`删除 ${sub.title}`}
                                onClick={() => setPendingDelete({ kind: "todo", id: sub.id, title: sub.title })}
                                className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-destructive"
                              >
                                <Icon name="close" size={12} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
              {!rootTodos.length ? (
                <p className="py-10 text-center text-sm text-muted-foreground">暂无目标，在上方添加一项开始追踪。</p>
              ) : null}
            </div>
          </div>
        ) : null}

        {tab === "schedules" ? (
          <div className="animate-panel-in mx-auto flex w-full max-w-[760px] flex-col gap-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!schTitle.trim() || !schPrompt.trim()) return;
                void createSchedule({
                  title: schTitle.trim(),
                  prompt: schPrompt.trim(),
                  kind: schKind,
                  expression: schExpr.trim() || "09:00",
                  timezone: "Asia/Shanghai",
                  status: "active",
                  activeHours: schActiveHoursEnabled ? { start: schStart, end: schEnd } : undefined,
                  autoDeliverIm: schAutoDeliverIm,
                });
                setSchTitle("");
                setSchPrompt("");
              }}
              className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-4"
            >
              <div className="grid gap-2 sm:grid-cols-3">
                <input
                  value={schTitle}
                  onChange={(e) => setSchTitle(e.target.value)}
                  placeholder="计划标题（如：每日晨报）"
                  className="h-9 rounded-xl bg-muted px-3 text-sm text-foreground outline-none sm:col-span-2"
                />
                <div className="flex gap-1.5">
                  <GlassSelect
                    aria-label="计划周期"
                    value={schKind}
                    onChange={(v) => setSchKind(v as ScheduleKind)}
                    options={[
                      { value: "daily", label: "每天" },
                      { value: "weekdays", label: "工作日" },
                      { value: "weekly", label: "每周" },
                      { value: "monthly", label: "每月" },
                      { value: "once", label: "单次" },
                      { value: "cron", label: "Cron" },
                    ]}
                    className="min-w-[100px] flex-1 bg-muted"
                  />
                  <input
                    value={schExpr}
                    onChange={(e) => setSchExpr(e.target.value)}
                    placeholder="09:00"
                    className="h-9 w-20 rounded-xl bg-muted px-2 text-xs text-foreground outline-none"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl bg-muted/50 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <Switch
                    label="活跃时段 / 免打扰"
                    checked={schActiveHoursEnabled}
                    onChange={setSchActiveHoursEnabled}
                  />
                  <span className="font-medium text-foreground">活跃时段 / 免打扰</span>
                  {schActiveHoursEnabled ? (
                    <div className="flex items-center gap-1.5">
                      <GlassSelect
                        testId="schedule-create-start"
                        aria-label="活跃开始时间"
                        value={schStart}
                        onChange={setSchStart}
                        options={TIME_SLOT_OPTIONS}
                        className="min-h-8 w-[84px] bg-background"
                      />
                      <span className="text-muted-foreground">至</span>
                      <GlassSelect
                        testId="schedule-create-end"
                        aria-label="活跃结束时间"
                        value={schEnd}
                        onChange={setSchEnd}
                        options={TIME_SLOT_OPTIONS}
                        className="min-h-8 w-[84px] bg-background"
                      />
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Switch
                    label="执行后自动推送 IM"
                    checked={schAutoDeliverIm}
                    onChange={setSchAutoDeliverIm}
                  />
                  <span className="font-medium text-foreground">执行后自动推送 IM</span>
                  {connectedImNames.length ? (
                    <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                      已连接：{connectedImNames.join(" / ")}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => uiStore.setState({ route: "channels" })}
                      className="cursor-pointer text-[11px] text-primary hover:underline"
                    >
                      去「远程」绑定微信/飞书
                    </button>
                  )}
                </div>
              </div>
              {schActiveHoursEnabled ? (
                <p className="px-1 text-[11px] text-muted-foreground">
                  支持跨午夜（例如 22:00 至 06:00），静默时段触发时将自动跳过。
                </p>
              ) : null}
              <div className="flex gap-2">
                <input
                  value={schPrompt}
                  onChange={(e) => setSchPrompt(e.target.value)}
                  placeholder="到期后执行的指令（Asia/Shanghai）…"
                  className="h-9 flex-1 rounded-xl bg-muted px-3 text-sm text-foreground outline-none"
                />
                <Pill type="submit" primary label="创建计划" />
              </div>
            </form>

            <div className="flex flex-col gap-2">
              {ws.schedules.map((s) => (
                <div key={s.id} className="rounded-2xl border border-border bg-card p-3.5">
                  <div className="flex items-center justify-between gap-2.5">
                    <TrackingPulse
                      active={s.status === "active"}
                      colorClass="bg-emerald-500"
                      label={s.status === "active" ? "计划启用中" : "已暂停"}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-foreground">{s.title}</span>
                        {s.activeHours ? (
                          <span
                            data-testid={`schedule-active-hours-${s.id}`}
                            className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums"
                          >
                            活跃 {s.activeHours.start}-{s.activeHours.end}
                          </span>
                        ) : null}
                        {s.autoDeliverIm !== false ? (
                          <span
                            data-testid={`schedule-auto-im-${s.id}`}
                            className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                          >
                            自动推 IM
                          </span>
                        ) : null}
                      </div>
                      <div className="text-xs text-muted-foreground">{goalSummary(s)} · {s.timezone}</div>
                      <div className="mt-1 truncate text-xs text-foreground/80">{s.prompt}</div>
                    </div>
                    <Switch
                      label={s.title}
                      checked={s.status === "active"}
                      onChange={(next) => void updateSchedule(s.id, { status: next ? "active" : "paused" })}
                    />
                    <Pill label="编辑" onClick={() => setEditingSch(s)} />
                    <Pill
                      label="记录"
                      onClick={() => {
                        const open = expandedSch === s.id ? null : s.id;
                        setExpandedSch(open);
                        if (open) void loadScheduleRuns(s.id);
                      }}
                    />
                    <button
                      type="button"
                      aria-label={`删除 ${s.title}`}
                      onClick={() => setPendingDelete({ kind: "schedule", id: s.id, title: s.title })}
                      className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive"
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                  {expandedSch === s.id ? (
                    <div className="animate-panel-in mt-2.5 flex flex-col gap-1 rounded-xl bg-muted/60 p-2.5 text-xs">
                      {(ws.scheduleRuns[s.id] ?? []).map((r) => (
                        <div key={r.id} className="flex justify-between gap-2">
                          <span>{formatScheduleOutcome(r.outcome || r.status)} · {r.summary || "已完成"}</span>
                          <span className="text-muted-foreground">{formatTime(r.ranAt || r.startedAt || 0)}</span>
                        </div>
                      ))}
                      {!(ws.scheduleRuns[s.id] ?? []).length ? (
                        <span className="text-muted-foreground">暂无执行记录</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
              {!ws.schedules.length ? (
                <p className="py-10 text-center text-sm text-muted-foreground">暂无定时计划</p>
              ) : null}
            </div>
          </div>
        ) : null}

        {tab === "watchers" ? (
          <div className="animate-panel-in mx-auto flex w-full max-w-[760px] flex-col gap-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!wTitle.trim() || !wTarget.trim()) return;
                void createWatcher({
                  name: wTitle.trim(),
                  sourceKind: wSource,
                  target: wTarget.trim(),
                  conditionSummary: wCond.trim() || "",
                  cooldownSec: Math.max(0, parseInt(wCooldown, 10) || 60),
                  status: "active",
                });
                setWTitle("");
                setWTarget("");
                setWCond("");
              }}
              className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-4"
            >
              <div className="grid gap-2 sm:grid-cols-3">
                <input
                  value={wTitle}
                  onChange={(e) => setWTitle(e.target.value)}
                  placeholder="监听器名称"
                  className="h-9 rounded-xl bg-muted px-3 text-sm text-foreground outline-none"
                />
                <GlassSelect
                  aria-label="监听源类型"
                  value={wSource}
                  onChange={setWSource}
                  options={WATCHER_SOURCES.map((s) => ({ value: s.id, label: s.label }))}
                  className="w-full bg-muted"
                />
                <input
                  type="number"
                  min={0}
                  value={wCooldown}
                  onChange={(e) => setWCooldown(e.target.value)}
                  placeholder="冷却秒数 (60)"
                  title="触发后冷却秒数"
                  className="h-9 rounded-xl bg-muted px-3 text-xs text-foreground outline-none"
                />
              </div>
              <input
                value={wTarget}
                onChange={(e) => setWTarget(e.target.value)}
                placeholder="目标 URL、监听路径或端点"
                className="h-9 rounded-xl bg-muted px-3 text-sm text-foreground outline-none"
              />
              <div className="flex gap-2">
                <input
                  value={wCond}
                  onChange={(e) => setWCond(e.target.value)}
                  placeholder="触发条件（可选）"
                  className="h-9 flex-1 rounded-xl bg-muted px-3 text-sm text-foreground outline-none"
                />
                <Pill
                  label="试跑"
                  onClick={async () => {
                    if (!wTarget.trim()) return;
                    const res = await api.dryRunWatcher({
                      sourceKind: wSource,
                      target: wTarget.trim(),
                      conditionSummary: wCond.trim(),
                    });
                    showToast(res.ok ? `试跑：${res.data.samplePreview || res.data.summary || (res.data.matched ? "匹配" : "未匹配")}` : res.error);
                  }}
                />
                <Pill type="submit" primary label="添加监听" />
              </div>
            </form>

            <div className="flex flex-col gap-2">
              {ws.watchers.map((w) => {
                const wName = w.name || w.title || w.id;
                const wSrc = w.sourceKind || w.kind || "http";
                const wActive = w.status ? w.status === "active" : Boolean(w.enabled);
                return (
                  <div key={w.id} className="rounded-2xl border border-border bg-card p-3.5">
                    <div className="flex items-center justify-between gap-2.5">
                      <TrackingPulse
                        active={wActive}
                        colorClass="bg-emerald-500"
                        label={wActive ? "监听运行中" : "已暂停"}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold text-foreground">{wName}</div>
                        <div className="truncate text-xs text-muted-foreground">
                          {wSrc} · {w.target}
                          {w.cooldownSec != null ? ` · 冷却 ${w.cooldownSec}s` : ""}
                        </div>
                      </div>
                      <Switch
                        label={wName}
                        checked={wActive}
                        onChange={(next) => void updateWatcher(w.id, { status: next ? "active" : "paused" })}
                      />
                      <Pill label="编辑" onClick={() => setEditingW(w)} />
                      <Pill
                        label="历史"
                        onClick={() => {
                          const open = expandedW === w.id ? null : w.id;
                          setExpandedW(open);
                          if (open) void loadWatcherHistory(w.id);
                        }}
                      />
                      <button
                        type="button"
                        aria-label={`删除 ${wName}`}
                        onClick={() => setPendingDelete({ kind: "watcher", id: w.id, title: wName })}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive"
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                    {expandedW === w.id ? (
                      <div className="animate-panel-in mt-2.5 flex flex-col gap-1 rounded-xl bg-muted/60 p-2.5 text-xs">
                        {(ws.watcherHistory[w.id] ?? []).map((h) => (
                          <div key={h.id} className="flex justify-between gap-2">
                            <span>{h.summary}</span>
                            <span className="text-muted-foreground">{formatTime(h.createdAt || h.triggeredAt || 0)}</span>
                          </div>
                        ))}
                        {!(ws.watcherHistory[w.id] ?? []).length ? (
                          <span className="text-muted-foreground">暂无触发历史</span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
              {!ws.watchers.length ? (
                <p className="py-10 text-center text-sm text-muted-foreground">暂无实时监听器</p>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {editingTodo ? (
        <TodoEditModal todo={editingTodo} onClose={() => setEditingTodo(null)} />
      ) : null}
      {editingSch ? (
        <ScheduleEditModal schedule={editingSch} onClose={() => setEditingSch(null)} />
      ) : null}
      {editingW ? (
        <WatcherEditModal watcher={editingW} onClose={() => setEditingW(null)} />
      ) : null}
      {pendingDelete ? (
        <ModalShell
          role="alertdialog"
          label="确认删除"
          onClose={() => setPendingDelete(null)}
          className="max-w-[360px]"
        >
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">确认删除</h3>
            <RoundButton icon="close" label="取消" onClick={() => setPendingDelete(null)} />
          </div>
          <div className="flex flex-col gap-4 p-5 text-xs text-muted-foreground">
            <p>确定删除「{pendingDelete.title}」吗？此操作无法撤销。</p>
            <div className="flex justify-end gap-2">
              <Pill label="取消" onClick={() => setPendingDelete(null)} />
              <Pill danger label="确认删除" onClick={confirmDelete} />
            </div>
          </div>
        </ModalShell>
      ) : null}
    </div>
  );
}

function TodoEditModal({ todo, onClose }: { todo: TodoItem; onClose: () => void }) {
  const [title, setTitle] = useState(todo.title);
  const [note, setNote] = useState(todo.note ?? todo.notes ?? "");
  const [category, setCategory] = useState(todo.category ?? "");
  return (
    <ModalShell label="编辑目标" onClose={onClose} className="max-w-[440px]">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <h3 className="text-sm font-semibold text-foreground">编辑目标</h3>
        <RoundButton icon="close" label="取消" onClick={onClose} />
      </div>
      <div className="flex flex-col gap-3 p-5">
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="目标标题" className="h-9 rounded-xl bg-muted px-3 text-sm outline-none" />
        <input value={category} onChange={(e) => setCategory(e.target.value)} placeholder="分类（可选）" className="h-9 rounded-xl bg-muted px-3 text-xs outline-none" />
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={4} placeholder="备注…" className="rounded-xl bg-muted p-3 text-xs outline-none" />
      </div>
      <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
        <Pill label="取消" onClick={onClose} />
        <Pill
          primary
          label="保存"
          onClick={() => {
            if (!title.trim()) return;
            void updateTodo(todo.id, { title: title.trim(), note: note.trim() || undefined, category: category.trim() || undefined });
            onClose();
          }}
        />
      </div>
    </ModalShell>
  );
}

function ScheduleEditModal({ schedule, onClose }: { schedule: Schedule; onClose: () => void }) {
  const channels = useStore(settingsStore, (s) => s.channels);
  const connectedImNames = getConnectedImLabels(channels);
  const [title, setTitle] = useState(schedule.title);
  const [prompt, setPrompt] = useState(schedule.prompt);
  const [kind, setKind] = useState<ScheduleKind>(schedule.kind);
  const [expression, setExpression] = useState(schedule.expression);
  const [activeHoursEnabled, setActiveHoursEnabled] = useState(Boolean(schedule.activeHours));
  const [start, setStart] = useState(schedule.activeHours?.start || "08:00");
  const [end, setEnd] = useState(schedule.activeHours?.end || "22:00");
  const [autoDeliverIm, setAutoDeliverIm] = useState(schedule.autoDeliverIm !== false);
  return (
    <ModalShell label="编辑计划" onClose={onClose} className="max-w-[500px]">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <h3 className="text-sm font-semibold text-foreground">编辑定时计划</h3>
        <RoundButton icon="close" label="取消" onClick={onClose} />
      </div>
      <div className="flex flex-col gap-3 p-5">
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="标题" className="h-9 rounded-xl bg-muted px-3 text-sm outline-none" />
        <div className="flex gap-2">
          <GlassSelect
            aria-label="计划周期"
            value={kind}
            onChange={(v) => setKind(v as ScheduleKind)}
            options={[
              { value: "daily", label: "每天" },
              { value: "weekdays", label: "工作日" },
              { value: "weekly", label: "每周" },
              { value: "monthly", label: "每月" },
              { value: "once", label: "单次" },
              { value: "cron", label: "Cron" },
            ]}
            className="flex-1 bg-muted"
          />
          <input value={expression} onChange={(e) => setExpression(e.target.value)} placeholder="09:00" className="h-9 w-28 rounded-xl bg-muted px-3 text-xs outline-none" />
        </div>
        <div className="flex flex-col gap-2 rounded-xl bg-muted/60 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">活跃时段 / 免打扰</span>
            <Switch label="活跃时段 / 免打扰" checked={activeHoursEnabled} onChange={setActiveHoursEnabled} />
          </div>
          {activeHoursEnabled ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <GlassSelect
                  testId="schedule-edit-start"
                  aria-label="活跃开始时间"
                  value={start}
                  onChange={setStart}
                  options={TIME_SLOT_OPTIONS}
                  className="min-h-8 flex-1 bg-background"
                />
                <span className="text-muted-foreground">至</span>
                <GlassSelect
                  testId="schedule-edit-end"
                  aria-label="活跃结束时间"
                  value={end}
                  onChange={setEnd}
                  options={TIME_SLOT_OPTIONS}
                  className="min-h-8 flex-1 bg-background"
                />
              </div>
              <span className="text-[11px] text-muted-foreground">支持跨午夜，如 22:00 至 06:00；静默时段自动跳过。</span>
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
            <div className="min-w-0">
              <div className="font-medium text-foreground">执行后自动推送 IM</div>
              <div className="text-[11px] text-muted-foreground">
                {connectedImNames.length
                  ? `已连接：${connectedImNames.join(" / ")}`
                  : "前往「远程」绑定微信或飞书后生效"}
              </div>
            </div>
            <Switch label="执行后自动推送 IM" checked={autoDeliverIm} onChange={setAutoDeliverIm} />
          </div>
        </div>
        <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={4} placeholder="执行指令" className="rounded-xl bg-muted p-3 text-xs outline-none" />
      </div>
      <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
        <Pill label="取消" onClick={onClose} />
        <Pill
          primary
          label="保存"
          onClick={() => {
            if (!title.trim() || !prompt.trim()) return;
            void updateSchedule(schedule.id, {
              title: title.trim(),
              prompt: prompt.trim(),
              kind,
              expression: expression.trim() || "09:00",
              ...(activeHoursEnabled
                ? { activeHours: { start, end } }
                : schedule.activeHours
                  ? { clearActiveHours: true }
                  : {}),
              autoDeliverIm,
            });
            onClose();
          }}
        />
      </div>
    </ModalShell>
  );
}

function WatcherEditModal({ watcher, onClose }: { watcher: WatcherItem; onClose: () => void }) {
  const [name, setName] = useState(watcher.name || watcher.title || "");
  const [sourceKind, setSourceKind] = useState(watcher.sourceKind || watcher.kind || "http");
  const [target, setTarget] = useState(watcher.target);
  const [conditionSummary, setConditionSummary] = useState(watcher.conditionSummary || watcher.condition || "");
  const [cooldownSec, setCooldownSec] = useState(String(watcher.cooldownSec ?? 60));
  return (
    <ModalShell label="编辑监听器" onClose={onClose} className="max-w-[480px]">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <h3 className="text-sm font-semibold text-foreground">编辑监听器</h3>
        <RoundButton icon="close" label="取消" onClick={onClose} />
      </div>
      <div className="flex flex-col gap-3 p-5">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="名称" className="h-9 rounded-xl bg-muted px-3 text-sm outline-none" />
        <div className="flex gap-2">
          <GlassSelect
            aria-label="监听源类型"
            value={sourceKind}
            onChange={setSourceKind}
            options={WATCHER_SOURCES.map((s) => ({ value: s.id, label: s.label }))}
            className="flex-1 bg-muted"
          />
          <input type="number" min={0} value={cooldownSec} onChange={(e) => setCooldownSec(e.target.value)} placeholder="冷却秒" className="h-9 w-28 rounded-xl bg-muted px-3 text-xs outline-none" />
        </div>
        <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="目标 URL / 路径" className="h-9 rounded-xl bg-muted px-3 text-xs outline-none" />
        <input value={conditionSummary} onChange={(e) => setConditionSummary(e.target.value)} placeholder="触发条件" className="h-9 rounded-xl bg-muted px-3 text-xs outline-none" />
      </div>
      <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
        <Pill label="取消" onClick={onClose} />
        <Pill
          primary
          label="保存"
          onClick={() => {
            if (!name.trim() || !target.trim()) return;
            void updateWatcher(watcher.id, {
              name: name.trim(),
              sourceKind,
              target: target.trim(),
              conditionSummary: conditionSummary.trim(),
              cooldownSec: Math.max(0, parseInt(cooldownSec, 10) || 60),
            });
            onClose();
          }}
        />
      </div>
    </ModalShell>
  );
}
