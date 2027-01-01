import React, { useEffect, useMemo, useState } from "react";
import { hasEscapeLayer, RoundButton, TrackingPulse } from "../../design/controls.tsx";
import { FileTypeIcon, Icon } from "../../design/icons.tsx";
import { goalSummary, isTodoDone } from "../../lib/goals.ts";
import { cn, formatBytes, formatTime, isSafeResourceUrl } from "../../lib/utils.ts";
import { chatStore, getActiveThreadData, MAIN_THREAD_ID } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { downloadArtifact, openArtifactPreview, selectThread, updateTodo } from "../../store/index.ts";
import { openMediaViewer, uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";
import type { Artifact } from "../../types/index.ts";

export function WorkbenchDrawer() {
  const [tab, setTab] = useState<"progress" | "artifacts">("progress");

  const liveStatus = useStore(workspaceStore, (s) => s.liveStatus);
  const schedules = useStore(workspaceStore, (s) => s.schedules);
  const todos = useStore(workspaceStore, (s) => s.todos);
  const artifacts = useStore(workspaceStore, (s) => s.artifacts);
  const activeTasks = useStore(chatStore, (s) => getActiveThreadData(s).tasks);
  const activeDecisions = useStore(chatStore, (s) => getActiveThreadData(s).decisions);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (hasEscapeLayer()) return;
      if (typeof document !== "undefined" && document.querySelector('[role="dialog"],[role="alertdialog"]')) return;
      uiStore.setState({ workbenchOpen: false });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const runningTasks = useMemo(() => {
    if (liveStatus) return liveStatus.runningTasks ?? [];
    return activeTasks.filter(
      (t) => t.state === "running" || t.state === "queued" || t.state === "waiting_decision",
    );
  }, [liveStatus, activeTasks]);

  const pendingDecisions = useMemo(() => {
    if (liveStatus) return liveStatus.pendingDecisions ?? [];
    return activeDecisions.filter((d) => d.status === "pending");
  }, [liveStatus, activeDecisions]);

  const activeSchedules = useMemo(
    () => schedules.filter((s) => s.status === "active"),
    [schedules],
  );

  const openTodos = useMemo(
    () => todos.filter((t) => !isTodoDone(t)),
    [todos],
  );

  const recentArtifacts = useMemo(
    () => artifacts.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 20),
    [artifacts],
  );

  const jumpToChat = (threadId?: string, messageId?: string | null) => {
    const tid = threadId || MAIN_THREAD_ID;
    selectThread(tid);
    chatStore.setState({ jumpMessageId: messageId ?? null });
    uiStore.setState({ route: "chat", splitOpen: false });
  };

  const previewArtifact = (art: Artifact) => {
    if (art.kind === "image") {
      const url = art.previewUrl || art.downloadUrl;
      if (url && isSafeResourceUrl(url, true)) {
        openMediaViewer([{ src: url, alt: art.title, artifactId: art.id, mime: art.mime }], 0);
        return;
      }
    }
    void openArtifactPreview(art);
  };

  return (
    <aside
      data-testid="workbench-drawer"
      aria-label="工作台"
      className="animate-panel-in flex h-full min-h-0 w-[340px] shrink-0 flex-col border-l border-border bg-card/70 backdrop-blur-md"
    >
      <div className="flex shrink-0 flex-col gap-3 border-b border-border/70 px-4 py-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">工作台</h2>
          <RoundButton
            icon="close"
            label="收起工作台"
            onClick={() => uiStore.setState({ workbenchOpen: false })}
          />
        </div>
        <div className="grid grid-cols-2 rounded-full bg-muted p-0.5 text-xs font-medium">
          <button
            type="button"
            data-testid="workbench-tab-progress"
            onClick={() => setTab("progress")}
            className={cn(
              "cursor-pointer rounded-full py-1.5 transition",
              tab === "progress" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            事项进度
          </button>
          <button
            type="button"
            data-testid="workbench-tab-artifacts"
            onClick={() => setTab("artifacts")}
            className={cn(
              "cursor-pointer rounded-full py-1.5 transition",
              tab === "artifacts" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            交付物
          </button>
        </div>
      </div>

      <div className="oka-thin-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        {tab === "progress" ? (
          <>
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
                <span>进行中任务</span>
                <span className="tabular-nums">{runningTasks.length}</span>
              </div>
              {runningTasks.length ? (
                runningTasks.map((t) => (
                  <button
                    key={t.taskId}
                    type="button"
                    onClick={() => jumpToChat(t.threadId)}
                    className="flex cursor-pointer flex-col gap-1.5 rounded-xl border border-border/80 bg-background/80 p-3 text-left transition hover:border-primary/40"
                  >
                    <div className="flex items-center gap-2">
                      <TrackingPulse active colorClass="bg-blue-500" label="任务执行中" />
                      <span className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
                        {t.title}
                      </span>
                    </div>
                    {t.stepLabel ? (
                      <div className="truncate text-[11px] text-muted-foreground">{t.stepLabel}</div>
                    ) : null}
                    {typeof t.progress === "number" ? (
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-blue-500 transition-all"
                          style={{ width: `${Math.max(0, Math.min(100, t.progress))}%` }}
                        />
                      </div>
                    ) : null}
                  </button>
                ))
              ) : (
                <p className="rounded-xl bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground">暂无进行中任务</p>
              )}
            </section>

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
                <span>待审批决策</span>
                <span className="tabular-nums">{pendingDecisions.length}</span>
              </div>
              {pendingDecisions.length ? (
                pendingDecisions.map((d) => (
                  <div
                    key={d.decisionId}
                    className="flex flex-col gap-2 rounded-xl border border-amber-500/35 bg-amber-50/70 p-3 dark:border-amber-400/30 dark:bg-amber-950/35"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-foreground">{d.title}</div>
                      {d.risk ? (
                        <div className="mt-0.5 text-[11px] text-amber-800 dark:text-amber-200">{d.risk}</div>
                      ) : null}
                    </div>
                    <div>
                      <button
                        type="button"
                        onClick={() => jumpToChat(d.threadId)}
                        className="inline-flex min-h-7 cursor-pointer items-center rounded-full bg-amber-500/20 px-2.5 text-[11px] font-medium text-amber-900 transition hover:bg-amber-500/30 dark:text-amber-100"
                      >
                        前往处理
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                <p className="rounded-xl bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground">暂无待审批项</p>
              )}
            </section>

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
                <span>定时计划</span>
                <span className="tabular-nums">{activeSchedules.length}</span>
              </div>
              {activeSchedules.length ? (
                activeSchedules.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => uiStore.setState({ route: "schedules" })}
                    className="flex cursor-pointer flex-col gap-1.5 rounded-xl border border-border/80 bg-background/80 p-3 text-left transition hover:border-primary/40"
                  >
                    <div className="truncate text-xs font-semibold text-foreground">{s.title}</div>
                    <div className="truncate text-[11px] text-muted-foreground">{goalSummary(s)}</div>
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {s.activeHours ? (
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
                          活跃 {s.activeHours.start}-{s.activeHours.end}
                        </span>
                      ) : null}
                      {s.autoDeliverIm !== false ? (
                        <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          自动推 IM
                        </span>
                      ) : null}
                    </div>
                  </button>
                ))
              ) : (
                <p className="rounded-xl bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground">暂无启用的定时计划</p>
              )}
            </section>

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
                <span>未完成待办</span>
                <span className="tabular-nums">{openTodos.length}</span>
              </div>
              {openTodos.length ? (
                openTodos.map((todo) => (
                  <div
                    key={todo.id}
                    className="flex items-center gap-2.5 rounded-xl border border-border/80 bg-background/80 px-3 py-2.5"
                  >
                    <button
                      type="button"
                      aria-label={`标记完成 ${todo.title}`}
                      onClick={() => void updateTodo(todo.id, { status: "done" })}
                      className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border transition hover:border-primary"
                    />
                    <button
                      type="button"
                      onClick={() => uiStore.setState({ route: "goals" })}
                      className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs font-medium text-foreground hover:text-primary"
                    >
                      {todo.title}
                    </button>
                  </div>
                ))
              ) : (
                <p className="rounded-xl bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground">暂无未完成待办</p>
              )}
            </section>
          </>
        ) : (
          <section className="flex flex-col gap-2">
            {recentArtifacts.length ? (
              recentArtifacts.map((art) => (
                <div
                  key={art.id}
                  className="flex flex-col gap-2 rounded-xl border border-border/80 bg-background/80 p-3"
                >
                  <div className="flex items-center gap-2.5">
                    <FileTypeIcon filename={art.title} size={28} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-semibold text-foreground">{art.title}</div>
                      <div className="text-[10px] text-muted-foreground tabular-nums">
                        {formatBytes(art.size)} · {formatTime(art.createdAt)}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                    <button
                      type="button"
                      onClick={() => previewArtifact(art)}
                      className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-full bg-muted px-2.5 text-[11px] font-medium text-foreground hover:opacity-85"
                    >
                      <Icon name="eye" size={12} />
                      <span>预览</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void downloadArtifact(art)}
                      className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-full bg-muted px-2.5 text-[11px] font-medium text-foreground hover:opacity-85"
                    >
                      <Icon name="download" size={12} />
                      <span>下载</span>
                    </button>
                    {art.threadId ? (
                      <button
                        type="button"
                        data-testid={`workbench-artifact-jump-${art.id}`}
                        onClick={() => jumpToChat(art.threadId, art.messageId ?? null)}
                        className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-full bg-muted px-2.5 text-[11px] font-medium text-foreground hover:opacity-85"
                      >
                        <Icon name="chat" size={12} />
                        <span>定位原对话</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              ))
            ) : (
              <p className="rounded-xl bg-muted/50 px-3 py-6 text-center text-xs text-muted-foreground">
                暂无近期交付物
              </p>
            )}
          </section>
        )}
      </div>
    </aside>
  );
}
