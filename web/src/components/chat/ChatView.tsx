import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import {
  chatStore,
  getActiveThreadData,
  isThreadAwaitingReply,
  patchDraft,
} from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { getMergedMessages, promoteInbox } from "../../store/index.ts";
import { uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";
import type { ChatMessage } from "../../types/index.ts";
import { ChatComposer } from "./ChatComposer.tsx";
import { MessageItem } from "./MessageItem.tsx";

export function ChatView({ compact }: { compact: boolean }) {
  const activeThreadId = useStore(chatStore, (s) => s.activeThreadId);
  const data = useStore(chatStore, (s) => getActiveThreadData(s));
  const awaitingReply = useStore(chatStore, (s) => isThreadAwaitingReply(s));
  const jumpMessageId = useStore(chatStore, (s) => s.jumpMessageId);
  const artifacts = useStore(workspaceStore, (s) => s.artifacts);
  const quotaBanner = useStore(uiStore, (s) => s.quotaBanner);

  const messages = useMemo(
    () => getMergedMessages(activeThreadId),
    [activeThreadId, data.messages],
  );

  const listRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const [dockHeight, setDockHeight] = useState(compact ? 72 : 88);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  // Stable callback so completed MessageItem rows never re-render during streaming
  const handleQuote = useCallback((target: ChatMessage) => {
    patchDraft(chatStore.getState().activeThreadId, (p) => ({ ...p, replyTo: target }));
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
  }, [messages.length, lastStreamSig, awaitingReply, activeThreadId, scrolledUp, scrollToBottom]);

  // Jump to highlighted search hit — wait until the target message actually renders
  // (e.g. after a delayed cross-thread snapshot loads) before clearing jumpMessageId.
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
      {/* Scrollable chat stream passing directly UNDER the floating glass composer */}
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
          compact ? "pt-[72px]" : "pt-[82px]",
        )}
      >
        {messages.map((m, idx) => {
          const prev = messages[idx - 1];
          const showTime = !prev || m.createdAt - prev.createdAt >= 300_000;
          return (
            <MessageItem
              key={m.id}
              msg={m}
              decisions={data.decisions}
              artifacts={artifacts}
              showTime={showTime}
              highlighted={highlightedId === m.id}
              onQuote={handleQuote}
            />
          );
        })}

        {awaitingReply ? (
          <div className="mx-auto flex w-full max-w-[768px] px-4">
            <div className="inline-flex h-10 items-center gap-1.5 rounded-[20px] bg-[#e9eaeb] px-4 dark:bg-[#252628]">
              <span className="animate-typing-dot size-1.5 rounded-full bg-muted-foreground" />
              <span className="animate-typing-dot size-1.5 rounded-full bg-muted-foreground [animation-delay:160ms]" />
              <span className="animate-typing-dot size-1.5 rounded-full bg-muted-foreground [animation-delay:320ms]" />
            </div>
          </div>
        ) : null}
      </div>

      {!messages.length && !awaitingReply ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-8">
          <p className="text-[15px] text-muted-foreground">发送消息，开始新聊天</p>
        </div>
      ) : null}

      {/* Floating bottom dock: inbox queue + scroll-to-bottom pill + glass composer */}
      <div
        ref={dockRef}
        className="pointer-events-none absolute bottom-0 left-0 right-0 z-20 flex flex-col items-center gap-2 px-4 pb-4 pt-2"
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
