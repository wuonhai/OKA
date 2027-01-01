import React, { useEffect, useMemo, useRef, useState } from "react";
import { ActivityGlyph } from "../../design/ActivityGlyph.tsx";
import { Icon } from "../../design/icons.tsx";
import { OkaDoneGlyph, OkaLogoMark } from "../../design/OkaDoneGlyph.tsx";
import { deriveIslandSnapshot, type IslandPhase, type IslandTraceItem } from "../../lib/islandState.ts";
import { cn, isReducedMotion } from "../../lib/utils.ts";
import { authStore, isModelConfigLocked } from "../../store/authStore.ts";
import { chatStore, getActiveThreadData, isThreadAwaitingReply, isThreadGenerating } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { getActiveModelRef, settingsStore } from "../../store/settingsStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

const CONFETTI_COLORS = ["#388bff", "#6ee7ff", "#ffffff", "#60a5fa"];

function ConfettiBurst({ runId }: { runId: number }) {
  if (runId <= 0 || isReducedMotion()) return null;
  return (
    <div key={runId} className="pointer-events-none absolute inset-0 overflow-visible" aria-hidden="true">
      {Array.from({ length: 14 }, (_, i) => {
        const angle = -Math.PI / 2 + (i / 13 - 0.5) * 2.4;
        const dist = 34 + (i % 4) * 14;
        const dx = Math.cos(angle) * dist;
        const dy = Math.sin(angle) * dist - 6;
        const rot = `${(i % 2 === 0 ? 1 : -1) * (120 + i * 24)}deg`;
        return (
          <span
            key={i}
            style={{
              left: "50%",
              top: "50%",
              backgroundColor: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
              ["--dx" as string]: `${dx}px`,
              ["--dy" as string]: `${dy}px`,
              ["--rot" as string]: rot,
              animation: "oka-confetti-pop 860ms cubic-bezier(0.18, 0.85, 0.28, 1) forwards",
            }}
            className="absolute h-2 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-[2px]"
          />
        );
      })}
    </div>
  );
}

function ProgressSpinner({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      className="shrink-0 animate-spin"
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r="7.5" fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="2.2" />
      <path d="M10 2.5 A7.5 7.5 0 0 1 17.5 10" fill="none" stroke="#60a5fa" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

function TraceStatusDot({ status }: { status: IslandTraceItem["status"] }) {
  if (status === "active") return <span className="size-2 shrink-0 animate-pulse rounded-full bg-[#60a5fa]" />;
  if (status === "failed") return <span className="size-2 shrink-0 rounded-full bg-rose-400" />;
  return <span className="size-2 shrink-0 rounded-full bg-emerald-400" />;
}

export function DynamicIsland({
  compact,
  name,
  onOpenProfile,
  onOpenSettings,
  onOpenModels,
  onOpenGoals,
}: {
  compact?: boolean;
  name: string;
  onOpenProfile: () => void;
  onOpenSettings: () => void;
  onOpenModels: () => void;
  onOpenGoals: () => void;
}) {
  const threadData = useStore(chatStore, (s) => getActiveThreadData(s));
  const awaitingReply = useStore(chatStore, (s) => isThreadAwaitingReply(s));
  const assistantName = useStore(authStore, (s) => s.bootstrap.profile.assistantName || "oka");
  const canShowModels = useStore(authStore, (s) => !isModelConfigLocked(s));
  const activeModelId = useStore(settingsStore, (s) => getActiveModelRef(s)?.modelId ?? null);
  const activeGoalsCount = useStore(workspaceStore, (s) => {
    let count = 0;
    for (const t of s.todos) {
      const done = t.status ? t.status === "done" || t.status === "dropped" : Boolean(t.completed);
      if (!done) count++;
    }
    return count;
  });

  const [expanded, setExpanded] = useState(false);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [displayPhase, setDisplayPhase] = useState<IslandPhase>("idle");
  const [doneRunId, setDoneRunId] = useState(0);
  const prevPhaseRef = useRef<IslandPhase>("idle");
  const terminalTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragStartY = useRef<number | null>(null);

  const generating = isThreadGenerating(threadData);

  const snap = useMemo(
    () =>
      deriveIslandSnapshot({
        assistantName,
        generating,
        awaitingReply,
        messages: threadData.messages,
        tasks: threadData.tasks,
        decisions: threadData.decisions,
        activeModelId,
        activeGoalsCount,
        inboxCount: threadData.inbox.length,
      }),
    [
      assistantName,
      generating,
      awaitingReply,
      threadData.messages,
      threadData.tasks,
      threadData.decisions,
      threadData.inbox.length,
      activeModelId,
      activeGoalsCount,
    ],
  );

  // Transition idle -> running -> done (brief celebratory glyph + confetti) -> idle
  // Use a persistent ref timer so unrelated renders never reset/stuck the terminal phase.
  useEffect(() => {
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = snap.phase;
    if (snap.phase === "running") {
      if (terminalTimerRef.current) {
        clearTimeout(terminalTimerRef.current);
        terminalTimerRef.current = null;
      }
      setDisplayPhase("running");
      return;
    }
    if (prev === "running" && snap.phase === "idle") {
      if (terminalTimerRef.current) clearTimeout(terminalTimerRef.current);
      if (snap.terminalOutcome === "error") {
        setDisplayPhase("attention");
      } else {
        setDisplayPhase("done");
        setDoneRunId((n) => n + 1);
      }
      terminalTimerRef.current = setTimeout(() => {
        terminalTimerRef.current = null;
        setDisplayPhase("idle");
      }, 2400);
    }
  }, [snap.phase, snap.terminalOutcome]);

  useEffect(() => {
    return () => {
      if (terminalTimerRef.current) {
        clearTimeout(terminalTimerRef.current);
        terminalTimerRef.current = null;
      }
    };
  }, []);

  // Escape cascades: trace detail -> expanded island collapse
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (selectedTraceId) {
        e.stopPropagation();
        setSelectedTraceId(null);
      } else {
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [expanded, selectedTraceId]);

  const width = expanded
    ? 378
    : compact
      ? displayPhase === "running" ? 236 : 212
      : snap.desktopWide && displayPhase === "running" ? 256 : 228;
  const height = expanded ? (compact ? 236 : 228) : compact ? 36 : 42;
  const radius = expanded ? 28 : height / 2;

  const compactLabel =
    displayPhase === "done"
      ? snap.doneShort
      : displayPhase === "attention"
        ? "需要留意"
        : displayPhase === "running"
          ? compact ? snap.mobileStatus : snap.desktopStatus
          : "有什么想一起做的？";

  const trace = snap.trace;
  const detailItem = useMemo(() => {
    if (!selectedTraceId || !trace) return null;
    if (selectedTraceId === "__thinking__") {
      return {
        id: "__thinking__",
        kind: "thinking" as const,
        tag: "思考",
        summary: trace.headline,
        detail: trace.fullThinking,
        status: trace.live ? "active" as const : "done" as const,
      };
    }
    return trace.items.find((it) => it.id === selectedTraceId) ?? null;
  }, [selectedTraceId, trace]);

  return (
    <div
      className={cn(
        "pointer-events-auto relative z-30 flex justify-center",
        compact ? "mt-[12px]" : "mt-[14px]",
      )}
    >
      <div
        data-testid="dynamic-island"
        role={expanded ? "region" : "button"}
        aria-label={expanded ? "oka 状态详情" : compactLabel}
        tabIndex={0}
        onClick={() => {
          if (!expanded) setExpanded(true);
        }}
        onKeyDown={(e) => {
          if (!expanded && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            setExpanded(true);
          }
        }}
        onPointerDown={(e) => {
          if (!expanded) dragStartY.current = e.clientY;
        }}
        onPointerMove={(e) => {
          if (!expanded && dragStartY.current !== null && e.clientY - dragStartY.current > 24) {
            dragStartY.current = null;
            setExpanded(true);
          }
        }}
        onPointerUp={() => {
          dragStartY.current = null;
        }}
        style={{ width, height, borderRadius: radius }}
        className={cn(
          "island-shell relative flex flex-col select-none",
          !expanded && "cursor-pointer overflow-visible",
          expanded && "overflow-hidden",
          displayPhase === "done" && "island-shell-done",
          displayPhase === "attention" && "island-shell-attention",
        )}
      >
        {!expanded ? (
          <div className="flex h-full w-full items-center gap-2 px-3">
            {/* Left slot: fixed width to prevent overlap */}
            <div className="flex size-6 shrink-0 items-center justify-center">
              {displayPhase === "running" ? (
                <ActivityGlyph icon={snap.icon} size={compact ? 18 : 20} color="#f8fafc" accent="#60a5fa" />
              ) : (
                <OkaLogoMark size={compact ? 18 : 20} tone="dark" />
              )}
            </div>

            {/* Center slot: strict truncation, zero overlap with left/right slots */}
            <div className="min-w-0 flex-1 overflow-hidden">
              {!compact ? (
                <p
                  className={cn(
                    "w-full truncate text-center text-[13px] font-medium tracking-[-0.01em]",
                    displayPhase === "idle" ? "text-white/90" : "text-white",
                  )}
                >
                  {compactLabel}
                </p>
              ) : displayPhase !== "idle" ? (
                <p className="w-full truncate text-center text-[12px] font-medium text-white/95">
                  {compactLabel}
                </p>
              ) : null}
            </div>

            {/* Right slot: spinner / OkaDoneGlyph + confetti / idle micro spacer */}
            <div className="relative flex size-6 shrink-0 items-center justify-center overflow-visible">
              {displayPhase === "running" ? (
                <ProgressSpinner size={compact ? 15 : 17} />
              ) : displayPhase === "done" ? (
                <>
                  <ConfettiBurst runId={doneRunId} />
                  <OkaDoneGlyph size={compact ? 22 : 24} tone="dark" runId={doneRunId} />
                </>
              ) : (
                <span className="size-1" />
              )}
            </div>
          </div>
        ) : (
          <div className="animate-fade-up flex h-full w-full flex-col gap-2.5 p-3.5 text-white">
            {/* Expanded header */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-white/10">
                  {displayPhase === "running" ? (
                    <ActivityGlyph icon={snap.icon} size={18} color="#f8fafc" accent="#60a5fa" />
                  ) : displayPhase === "done" ? (
                    <OkaDoneGlyph size={22} tone="dark" runId={doneRunId} playing={false} />
                  ) : (
                    <OkaLogoMark size={18} tone="dark" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold leading-tight text-white">
                    {detailItem
                      ? `${detailItem.tag}详情`
                      : displayPhase === "running"
                        ? snap.runningTitle
                        : displayPhase === "done"
                          ? snap.doneTitle
                          : name}
                  </div>
                  <div className="truncate text-[11px] text-white/60">
                    {activeModelId ? `模型 ${activeModelId}` : snap.runningSub}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {detailItem ? (
                  <button
                    type="button"
                    data-testid="island-trace-back"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedTraceId(null);
                    }}
                    className="cursor-pointer rounded-full bg-white/12 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-white/20"
                  >
                    ‹ 返回摘要
                  </button>
                ) : (
                  <span className="rounded-full bg-[#1a2e4d] px-2.5 py-0.5 text-[10px] font-medium text-[#7cb8ff]">
                    {displayPhase === "running" ? snap.stepChip || "进行中" : displayPhase === "done" ? "已完成" : "待命中"}
                  </span>
                )}
                <button
                  type="button"
                  aria-label="收起灵动岛"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedTraceId(null);
                    setExpanded(false);
                  }}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white/75 hover:bg-white/20 hover:text-white"
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            </div>

            {/* Inner trace box (3-level progressive disclosure) */}
            <div className="oka-thin-scroll min-h-0 flex-1 overflow-y-auto rounded-2xl bg-white/[0.06] px-3 py-2">
              {detailItem ? (
                <div
                  data-testid="island-trace-full-thinking"
                  className="whitespace-pre-wrap break-words text-[12px] leading-[1.55] text-white/88"
                >
                  {detailItem.detail || detailItem.summary}
                </div>
              ) : trace ? (
                <div data-testid="island-trace-summary" className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-[11px] text-white/60">
                    <span>{trace.headline}</span>
                    {trace.fullThinking ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedTraceId("__thinking__");
                        }}
                        className="cursor-pointer text-[#7cb8ff] hover:underline"
                      >
                        细看思考 ({trace.charCount} 字) ›
                      </button>
                    ) : null}
                  </div>
                  {trace.items.slice(-4).map((it) => (
                    <button
                      key={it.id}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedTraceId(it.id);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2 py-1 text-left transition hover:bg-white/10"
                    >
                      <TraceStatusDot status={it.status} />
                      <span className="shrink-0 rounded bg-white/12 px-1.5 py-0.5 text-[10px] font-medium text-white/85">
                        {it.tag}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[12px] text-white/90">{it.summary}</span>
                      <Icon name="chevronRight" size={11} color="rgba(255,255,255,0.45)" />
                    </button>
                  ))}
                </div>
              ) : (
                <div className="flex h-full flex-col justify-center gap-1.5 text-[12px] text-white/70">
                  <div className="text-[11px] text-white/50">输入指令后，胶囊将按环节实时切换：</div>
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-[#1a2e4d] px-1.5 py-0.5 text-[10px] font-medium text-[#7cb8ff]">思考</span>
                    <span className="truncate">实时摘要 · 点击可展开细看推理链</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-[#1a2e4d] px-1.5 py-0.5 text-[10px] font-medium text-[#7cb8ff]">工具</span>
                    <span className="truncate">仅展示可读短名，完成自动播打勾动画</span>
                  </div>
                </div>
              )}
            </div>

            {/* Quick actions */}
            <div className="flex shrink-0 items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => { setExpanded(false); onOpenProfile(); }}
                  className="cursor-pointer rounded-full bg-white/10 px-2.5 py-1 text-[11px] text-white/85 hover:bg-white/20"
                >
                  资料
                </button>
                <button
                  type="button"
                  onClick={() => { setExpanded(false); onOpenGoals(); }}
                  className="cursor-pointer rounded-full bg-white/10 px-2.5 py-1 text-[11px] text-white/85 hover:bg-white/20"
                >
                  目标
                </button>
                {canShowModels ? (
                  <button
                    type="button"
                    onClick={() => { setExpanded(false); onOpenModels(); }}
                    className="cursor-pointer rounded-full bg-[#1e40af]/70 px-2.5 py-1 text-[11px] text-[#dbeafe] hover:bg-[#1e40af]"
                  >
                    模型中心
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => { setExpanded(false); onOpenSettings(); }}
                  className="cursor-pointer rounded-full bg-white/10 px-2.5 py-1 text-[11px] text-white/85 hover:bg-white/20"
                >
                  设置
                </button>
              </div>
              {displayPhase === "running" ? (
                <div className="h-1 w-14 overflow-hidden rounded-full bg-white/15">
                  <div
                    className="h-full rounded-full bg-[#60a5fa] transition-all duration-300"
                    style={{ width: `${Math.round(Math.max(0.12, snap.progress) * 100)}%` }}
                  />
                </div>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
