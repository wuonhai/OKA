import React, { useMemo } from "react";
import { GLASS_CLASS } from "../../design/glass.ts";
import { cn } from "../../lib/utils.ts";
import { chatStore, getActiveThreadData, MAIN_THREAD_ID } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { selectThread } from "../../store/index.ts";
import { uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

export function TaskStatusBar() {
  const liveStatus = useStore(workspaceStore, (s) => s.liveStatus);
  const activeTasks = useStore(chatStore, (s) => getActiveThreadData(s).tasks);
  const activeDecisions = useStore(chatStore, (s) => getActiveThreadData(s).decisions);
  const viewportWidth = useStore(uiStore, (s) => s.viewportWidth);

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

  const queuedSchedules = liveStatus?.queuedSchedules ?? 0;

  if (!runningTasks.length && !pendingDecisions.length && queuedSchedules <= 0) {
    return null;
  }

  const jumpToPendingDecision = () => {
    const first = pendingDecisions[0];
    const targetThread = first?.threadId || MAIN_THREAD_ID;
    if (chatStore.getState().activeThreadId !== targetThread) {
      selectThread(targetThread);
    }
    uiStore.setState({ route: "chat", splitOpen: false });
    if (typeof document !== "undefined") {
      requestAnimationFrame(() => {
        const el =
          (first && document.querySelector(`[data-decision-id="${first.decisionId}"]`)) ||
          document.querySelector('[data-testid="pending-decisions-tray"]');
        el?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      });
    }
  };

  const handleRunningClick = () => {
    if (viewportWidth >= 1024) {
      uiStore.setState({ workbenchOpen: true });
      return;
    }
    const first = runningTasks[0];
    const targetThread = first?.threadId || MAIN_THREAD_ID;
    if (chatStore.getState().activeThreadId !== targetThread) {
      selectThread(targetThread);
    }
    uiStore.setState({ route: "chat" });
  };

  return (
    <div
      data-testid="task-status-bar"
      role="status"
      aria-live="polite"
      className={cn(
        "mx-auto flex w-full max-w-[768px] flex-wrap items-center gap-1.5 rounded-2xl px-2.5 py-1.5",
        GLASS_CLASS.quietPill,
      )}
    >
      {pendingDecisions.length > 0 ? (
        <button
          type="button"
          data-testid="status-pending-decisions"
          onClick={jumpToPendingDecision}
          className="inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 text-xs font-medium text-amber-800 transition hover:bg-amber-500/25 active:scale-95 dark:text-amber-200"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
          <span className="tabular-nums">{pendingDecisions.length} 项待审批</span>
        </button>
      ) : null}

      {runningTasks.length > 0 ? (
        <button
          type="button"
          data-testid="status-running-tasks"
          onClick={handleRunningClick}
          className="inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-full bg-blue-500/15 px-2.5 text-xs font-medium text-blue-700 transition hover:bg-blue-500/25 active:scale-95 dark:text-blue-200"
        >
          <span className="relative flex size-2 shrink-0 items-center justify-center">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-blue-500/60" />
            <span className="relative inline-flex size-1.5 rounded-full bg-blue-500" />
          </span>
          <span className="tabular-nums">{runningTasks.length} 个任务进行中</span>
        </button>
      ) : null}

      {queuedSchedules > 0 ? (
        <button
          type="button"
          data-testid="status-queued-schedules"
          onClick={() => uiStore.setState({ route: "schedules" })}
          className="inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-full bg-muted/90 px-2.5 text-xs font-medium text-foreground transition hover:bg-muted active:scale-95"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/70" />
          <span className="tabular-nums">{queuedSchedules} 个定时排队中</span>
        </button>
      ) : null}
    </div>
  );
}
