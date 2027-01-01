import React, { useEffect, useState } from "react";
import { Pill, Switch } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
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
import { showToast } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";
import type { ScheduleKind } from "../../types/index.ts";

export function GoalsView({ initialTab = "goals" }: { initialTab?: "goals" | "schedules" | "watchers" }) {
  const ws = useStore(workspaceStore);
  const [tab, setTab] = useState<"goals" | "schedules" | "watchers">(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Todo form
  const [todoTitle, setTodoTitle] = useState("");
  const [subParent, setSubParent] = useState<string | null>(null);

  // Schedule form
  const [schTitle, setSchTitle] = useState("");
  const [schPrompt, setSchPrompt] = useState("");
  const [schKind, setSchKind] = useState<ScheduleKind>("daily");
  const [schExpr, setSchExpr] = useState("09:00");
  const [expandedSch, setExpandedSch] = useState<string | null>(null);

  // Watcher form
  const [wTitle, setWTitle] = useState("");
  const [wTarget, setWTarget] = useState("");
  const [wCond, setWCond] = useState("");
  const [expandedW, setExpandedW] = useState<string | null>(null);

  const rootTodos = ws.todos.filter((t) => !t.parentId);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <div className="flex items-center justify-between border-b border-border px-6 py-4">
        <h1 className="text-lg font-bold text-foreground">目标与自动化</h1>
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
      </div>

      <div className="oka-thin-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-5">
        {tab === "goals" ? (
          <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4">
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
                      <Pill label="子目标" onClick={() => setSubParent(todo.id)} />
                      <button
                        type="button"
                        aria-label="删除目标"
                        onClick={() => void deleteTodo(todo.id)}
                        className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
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
                                onClick={() => void deleteTodo(sub.id)}
                                className="cursor-pointer text-muted-foreground hover:text-destructive"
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
          <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4">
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
                  <select
                    value={schKind}
                    onChange={(e) => setSchKind(e.target.value as ScheduleKind)}
                    className="h-9 flex-1 rounded-xl bg-muted px-2 text-xs text-foreground outline-none"
                  >
                    <option value="daily">每天</option>
                    <option value="weekdays">工作日</option>
                    <option value="weekly">每周</option>
                    <option value="monthly">每月</option>
                    <option value="once">单次</option>
                    <option value="cron">Cron</option>
                  </select>
                  <input
                    value={schExpr}
                    onChange={(e) => setSchExpr(e.target.value)}
                    placeholder="09:00"
                    className="h-9 w-20 rounded-xl bg-muted px-2 text-xs text-foreground outline-none"
                  />
                </div>
              </div>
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
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold text-foreground">{s.title}</div>
                      <div className="text-xs text-muted-foreground">{goalSummary(s)} · {s.timezone}</div>
                      <div className="mt-1 truncate text-xs text-foreground/80">{s.prompt}</div>
                    </div>
                    <Switch
                      label={s.title}
                      checked={s.status === "active"}
                      onChange={(next) => void updateSchedule(s.id, { status: next ? "active" : "paused" })}
                    />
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
                      onClick={() => void deleteSchedule(s.id)}
                      className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                  {expandedSch === s.id ? (
                    <div className="mt-2.5 flex flex-col gap-1 rounded-xl bg-muted/60 p-2.5 text-xs">
                      {(ws.scheduleRuns[s.id] ?? []).map((r) => (
                        <div key={r.id} className="flex justify-between gap-2">
                          <span>{r.outcome || r.status || "ok"} · {r.summary || "已完成"}</span>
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
          <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!wTitle.trim() || !wTarget.trim()) return;
                void createWatcher({
                  name: wTitle.trim(),
                  sourceKind: "http",
                  target: wTarget.trim(),
                  conditionSummary: wCond.trim() || "",
                  status: "active",
                });
                setWTitle("");
                setWTarget("");
                setWCond("");
              }}
              className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-4"
            >
              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  value={wTitle}
                  onChange={(e) => setWTitle(e.target.value)}
                  placeholder="监听器名称"
                  className="h-9 rounded-xl bg-muted px-3 text-sm text-foreground outline-none"
                />
                <input
                  value={wTarget}
                  onChange={(e) => setWTarget(e.target.value)}
                  placeholder="目标 URL 或路径"
                  className="h-9 rounded-xl bg-muted px-3 text-sm text-foreground outline-none"
                />
              </div>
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
                      sourceKind: "http",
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
                const wSource = w.sourceKind || w.kind || "http";
                const wActive = w.status ? w.status === "active" : Boolean(w.enabled);
                return (
                  <div key={w.id} className="rounded-2xl border border-border bg-card p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold text-foreground">{wName}</div>
                        <div className="truncate text-xs text-muted-foreground">{wSource} · {w.target}</div>
                      </div>
                      <Switch
                        label={wName}
                        checked={wActive}
                        onChange={(next) => void updateWatcher(w.id, { status: next ? "active" : "paused" })}
                      />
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
                        onClick={() => void deleteWatcher(w.id)}
                        className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                    {expandedW === w.id ? (
                      <div className="mt-2.5 flex flex-col gap-1 rounded-xl bg-muted/60 p-2.5 text-xs">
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
    </div>
  );
}
