import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { authStore } from "../../store/authStore.ts";
import {
  chatStore,
  getActiveThreadData,
  isThreadAwaitingReply,
  patchDraft,
} from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { getMergedMessages, prefillAndFocusChat, promoteInbox } from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";
import type { ChatMessage } from "../../types/index.ts";
import { ChatComposer } from "./ChatComposer.tsx";
import { DecisionCardView } from "./DecisionCardView.tsx";
import { MessageItem } from "./MessageItem.tsx";
import { TaskStatusBar } from "./TaskStatusBar.tsx";

const DEFAULT_STARTERS = [
  { id: "default-briefing", label: "每日热点简报定时计划", query: "帮我创建一个每天早上 09:00 推送的科技热点简报定时计划" },
  { id: "default-table", label: "整理并对比文档表格", query: "帮我把上传的文档整理成清晰的对比表格并提炼核心结论" },
  { id: "default-review", label: "巡检待办与近期交付", query: "帮我汇总当前未完成的待办目标和最近生成的交付物" },
  { id: "default-plugins", label: "探索已安装插件能力", query: "帮我介绍一下当前已启用的插件包与技能分别能做什么" },
];

export function ChatView({
  compact,
  hasFloatingMenu = compact,
}: {
  compact: boolean;
  hasFloatingMenu?: boolean;
}) {
  const activeThreadId = useStore(chatStore, (s) => s.activeThreadId);
  const data = useStore(chatStore, (s) => getActiveThreadData(s));
  const awaitingReply = useStore(chatStore, (s) => isThreadAwaitingReply(s));
  const jumpMessageId = useStore(chatStore, (s) => s.jumpMessageId);
  const artifacts = useStore(workspaceStore, (s) => s.artifacts);
  const quotaBanner = useStore(uiStore, (s) => s.quotaBanner);
  const assistantName = useStore(authStore, (s) => s.bootstrap.profile.assistantName || "OKA");
  const plugins = useStore(settingsStore, (s) => s.plugins);

  const starterPills = useMemo(() => {
    const list: Array<{ id: string; label: string; query: string }> = [];
    for (const p of plugins) {
      if (!p.enabled || !p.showcases?.length) continue;
      for (const sc of p.showcases) {
        if (!sc.query?.trim() || !sc.text?.trim()) continue;
        list.push({ id: `${p.id}:${sc.id}`, label: sc.text, query: sc.query });
        if (list.length >= 4) return list;
      }
    }
    for (const d of DEFAULT_STARTERS) {
      if (list.length >= 4) break;
      list.push(d);
    }
    return list;
  }, [plugins]);

  const messages = useMemo(
    () => getMergedMessages(activeThreadId),
    [activeThreadId, data.messages],
  );

  // Fast O(1) lookup for quote previews while preserving React.memo on completed MessageItem rows
  const msgById = useMemo(() => {
    const map = new Map<string, ChatMessage>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  const unrenderedPendingDecisions = useMemo(() => {
    const referenced = new Set<string>();
    for (const m of messages) {
      for (const b of m.blocks) {
        if (b.type === "decision_ref") {
          const id = b.decision_id ?? b.decisionId;
          if (id) referenced.add(id);
        }
      }
    }
    return data.decisions.filter((d) => d.status === "pending" && !referenced.has(d.decisionId));
  }, [messages, data.decisions]);

  // 370ms debounced typing indicator to avoid brief flicker on fast replies
  const [showTypingDots, setShowTypingDots] = useState(false);
  useEffect(() => {
    if (!awaitingReply) {
      setShowTypingDots(false);
      return;
    }
    const timer = setTimeout(() => setShowTypingDots(true), 370);
    return () => clearTimeout(timer);
  }, [awaitingReply]);

  const listRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const prevPendingCountRef = useRef(0);
  const [dockHeight, setDockHeight] = useState(compact ? 72 : 88);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  // Stable callbacks so completed MessageItem rows never re-render during streaming
  const handleQuote = useCallback((target: ChatMessage) => {
    patchDraft(chatStore.getState().activeThreadId, (p) => ({ ...p, replyTo: target }));
  }, []);

  const handleJumpToMessage = useCallback((messageId: string) => {
    chatStore.setState({ jumpMessageId: messageId });
  }, []);

  // Dynamic clearance for the floating glass composer dock
  useEffect(() => {
    const el = dockRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = Math.ceil(entries[0]?.contentRect.height ?? 0);
      if (h > 0) setDockHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const scrollToBottom = useCallback((smooth = true) => {
    const el = listRef.current;
    if (!el || typeof el.scrollTo !== "function") return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    setScrolledUp(false);
  }, []);

  const lastMsg = messages.at(-1);
  const lastStreamSig = useMemo(() => {
    if (!lastMsg) return "";
    let len = 0;
    for (let i = 0; i < lastMsg.blocks.length; i++) {
      const b = lastMsg.blocks[i];
      if (b.type === "text") len += b.markdown.length;
    }
    return `${lastMsg.id}:${lastMsg.blocks.length}:${len}:${lastMsg.thinking?.length ?? 0}`;
  }, [lastMsg]);

  // Auto-follow bottom on new messages and live streaming growth
  useEffect(() => {
    if (!scrolledUp) scrollToBottom(false);
  }, [messages.length, lastStreamSig, showTypingDots, activeThreadId, scrolledUp, scrollToBottom]);

  // Always reveal newly arrived pending approval cards so they are immediately clickable
  useEffect(() => {
    const count = unrenderedPendingDecisions.length;
    if (count > prevPendingCountRef.current) {
      scrollToBottom(true);
    }
    prevPendingCountRef.current = count;
  }, [unrenderedPendingDecisions.length, scrollToBottom]);

  // Jump to highlighted search hit or quoted message
  useEffect(() => {
    if (!jumpMessageId) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(jumpMessageId)
        : jumpMessageId.replace(/["\\]/g, "\\$&");
    const row = listRef.current?.querySelector(`[data-message-id="${escaped}"]`);
    if (row) {
      if (typeof row.scrollIntoView === "function") {
        row.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      setHighlightedId(jumpMessageId);
      chatStore.setState({ jumpMessageId: null });
      const t = setTimeout(() => setHighlightedId(null), 2000);
      return () => clearTimeout(t);
    }
  }, [jumpMessageId, messages]);

  const handleComposerSend = useCallback(() => {
    scrollToBottom(false);
  }, [scrollToBottom]);

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      onDragOver={(e) => { e.preventDefault(); setDropping(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDropping(false); }}
      onDrop={(e) => {
        e.preventDefault();
        setDropping(false);
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length) {
          patchDraft(chatStore.getState().activeThreadId, (p) => ({ ...p, files: [...p.files, ...files] }));
        }
      }}
    >
      <div
        ref={listRef}
        data-testid="chat-messages"
        onScroll={(e) => {
          const el = e.currentTarget;
          setScrolledUp(el.scrollHeight - el.clientHeight - el.scrollTop > 48);
        }}
        style={{ paddingBottom: dockHeight + 16 }}
        className={cn(
          "oka-thin-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto",
          compact || hasFloatingMenu ? "pt-14" : "pt-5",
        )}
      >
        {messages.map((m, idx) => {
          const prev = messages[idx - 1];
          const showTime = !prev || m.createdAt - prev.createdAt >= 300_000;
          const replyToMsg = m.replyToId ? msgById.get(m.replyToId) ?? null : null;
          return (
            <MessageItem
              key={m.id}
              msg={m}
              replyToMsg={replyToMsg}
              decisions={data.decisions}
              artifacts={artifacts}
              showTime={showTime}
              highlighted={highlightedId === m.id}
              onQuote={handleQuote}
              onJumpToMessage={handleJumpToMessage}
            />
          );
        })}

        {unrenderedPendingDecisions.length ? (
          <div
            data-testid="pending-decisions-tray"
            className="mx-auto flex w-full max-w-[768px] flex-col gap-2 px-4"
          >
            {unrenderedPendingDecisions.map((dec) => (
              <DecisionCardView key={dec.decisionId} card={dec} />
            ))}
          </div>
        ) : null}

        {showTypingDots ? (
          <div data-testid="typing-indicator" className="mx-auto flex w-full max-w-[768px] px-4">
            <div className="inline-flex h-10 items-center gap-1.5 rounded-[20px] bg-[#e9eaeb] px-4 dark:bg-[#252628]">
              <span className="animate-typing-dot size-1.5 rounded-full bg-muted-foreground" />
              <span className="animate-typing-dot size-1.5 rounded-full bg-muted-foreground [animation-delay:160ms]" />
              <span className="animate-typing-dot size-1.5 rounded-full bg-muted-foreground [animation-delay:320ms]" />
            </div>
          </div>
        ) : null}
      </div>

      {!messages.length && !awaitingReply && !unrenderedPendingDecisions.length ? (
        <div
          data-testid="chat-empty-hero"
          className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 pb-28"
        >
          <div className="pointer-events-auto flex w-full max-w-[600px] flex-col items-center gap-4 text-center">
            <div className="flex flex-col gap-1.5">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-[28px]">
                你好，我是 {assistantName}
              </h1>
              <p className="text-sm text-muted-foreground">
                随时处理对话、定时计划、插件任务与交付物
              </p>
            </div>
            <div
              data-testid="quick-starter-pills"
              className="flex flex-wrap items-center justify-center gap-2 pt-1"
            >
              {starterPills.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => prefillAndFocusChat(item.query)}
                  className={cn(
                    "inline-flex min-h-9 cursor-pointer items-center rounded-full px-3.5 py-1.5 text-xs font-medium text-foreground transition hover:opacity-90 active:scale-95",
                    GLASS_CLASS.quietPill,
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      <div
        ref={dockRef}
        className="safe-bottom pointer-events-none absolute bottom-0 left-0 right-0 z-20 flex flex-col items-center gap-2 bg-gradient-to-t from-background via-background/85 to-transparent px-4 pb-4 pt-6"
      >
        {scrolledUp ? (
          <button
            type="button"
            aria-label="回到最新消息"
            onClick={() => scrollToBottom(true)}
            className={cn(
              "pointer-events-auto animate-pop-in flex size-9 cursor-pointer items-center justify-center rounded-full text-foreground transition hover:opacity-90 active:scale-95",
              GLASS_CLASS.quietPill,
            )}
          >
            <Icon name="chevronDown" size={18} />
          </button>
        ) : null}

        {data.inbox.length ? (
          <div className="pointer-events-auto flex w-full max-w-[768px] flex-col gap-1.5">
            {data.inbox.map((item) => (
              <div
                key={item.id}
                className="flex items-center gap-2 rounded-2xl border border-border bg-card/90 px-3 py-2 text-xs shadow-sm backdrop-blur-md"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[11px] font-medium text-muted-foreground">排队指令 ({item.kind})</div>
                  <div className="truncate text-foreground">{item.text}</div>
                </div>
                <button
                  type="button"
                  onClick={() => void promoteInbox(item.taskId, item.id, "steer")}
                  className="cursor-pointer rounded-full bg-muted px-2.5 py-1 font-medium text-foreground hover:opacity-85"
                >
                  改为插队
                </button>
                <button
                  type="button"
                  onClick={() => void promoteInbox(item.taskId, item.id, "interrupt")}
                  className="cursor-pointer rounded-full bg-foreground px-2.5 py-1 font-medium text-background hover:opacity-85"
                >
                  立即打断
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {quotaBanner ? (
          <div
            data-testid="quota-exceeded-banner"
            role="alert"
            className="pointer-events-auto flex w-full max-w-[768px] items-center justify-between gap-2 rounded-2xl border border-amber-500/40 bg-amber-50 px-4 py-2.5 text-xs font-medium text-amber-900 shadow-sm dark:border-amber-400/30 dark:bg-amber-950/80 dark:text-amber-200"
          >
            <span>{quotaBanner}</span>
            <button
              type="button"
              aria-label="关闭额度提示"
              onClick={() => uiStore.setState({ quotaBanner: null })}
              className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-black/8 dark:hover:bg-white/12"
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        ) : null}

        <div className="pointer-events-auto w-full">
          <TaskStatusBar />
        </div>

        <div className="pointer-events-auto w-full">
          <ChatComposer onSend={handleComposerSend} />
        </div>
      </div>

      {dropping ? (
        <div className="pointer-events-none absolute inset-4 z-40 flex flex-col items-center justify-center rounded-3xl border-2 border-dashed border-primary bg-card/90 backdrop-blur-sm">
          <Icon name="clip" size={32} className="text-primary" />
          <p className="pt-2 text-sm font-medium text-foreground">松开以添加附件</p>
        </div>
      ) : null}
    </div>
  );
}
