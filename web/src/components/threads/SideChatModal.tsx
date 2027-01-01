import React, { useMemo, useState } from "react";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { cn, formatThreadDate } from "../../lib/utils.ts";
import { chatStore, MAIN_THREAD_ID } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { createThread, deleteThread, selectThread } from "../../store/index.ts";
import { uiStore } from "../../store/uiStore.ts";
import type { ChatThread } from "../../types/index.ts";

export function SideChatModal({ onClose }: { onClose: () => void }) {
  const threads = useStore(chatStore, (s) => s.threads);
  const activeThreadId = useStore(chatStore, (s) => s.activeThreadId);
  const viewportWidth = useStore(uiStore, (s) => s.viewportWidth);
  const [input, setInput] = useState("");
  const [creating, setCreating] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ChatThread | null>(null);

  const filtered = useMemo(() => {
    const q = input.trim().toLowerCase();
    return threads
      .filter((t) => !t.archived)
      .filter((t) => !q || t.title.toLowerCase().includes(q))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
  }, [threads, input]);

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const title = input.trim() || "新旁聊";
      const id = await createThread(title);
      if (id) {
        uiStore.setState({ route: "chat", sideChatOpen: false });
      }
    } finally {
      setCreating(false);
    }
  };

  const openFullHistory = () => {
    if (viewportWidth >= 960) {
      uiStore.setState({ route: "chat", sideChatOpen: false, sidebarCollapsed: false });
    } else {
      uiStore.setState({ route: "chat", sideChatOpen: false, drawerOpen: true });
    }
  };

  return (
    <ModalShell
      testId="side-chat-modal"
      label="快速旁聊"
      onClose={onClose}
      className="max-w-[580px] overflow-hidden"
    >
      {/* Top Spotlight-style search / create bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-[200px] flex-1 items-center gap-2">
          <Icon name="chat" size={17} className="shrink-0 text-muted-foreground" />
          <input
            autoFocus
            data-testid="side-chat-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleCreate();
              }
            }}
            placeholder="输入话题开启新旁聊，或搜索历史旁聊…"
            className="h-8 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Pill
            testId="side-chat-create-btn"
            primary
            disabled={creating}
            label="开启旁聊"
            onClick={() => void handleCreate()}
          />
          <Pill
            testId="side-chat-main-btn"
            label="返回主聊天"
            onClick={() => {
              selectThread(MAIN_THREAD_ID);
              uiStore.setState({ route: "chat", sideChatOpen: false });
            }}
          />
          <RoundButton icon="close" label="关闭" onClick={onClose} />
        </div>
      </div>

      {/* Middle filtered side-chat list */}
      <div className="oka-thin-scroll flex max-h-[340px] min-h-[140px] flex-col gap-1 overflow-y-auto p-3">
        {filtered.map((t) => {
          const active = activeThreadId === t.id;
          return (
            <div
              key={t.id}
              className={cn(
                "group flex min-h-10 items-center gap-2 rounded-xl px-3 py-1.5 transition",
                active ? "bg-muted font-medium text-foreground" : "hover:bg-muted/70",
              )}
            >
              <button
                type="button"
                onClick={() => {
                  selectThread(t.id);
                  uiStore.setState({ route: "chat", sideChatOpen: false });
                }}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
              >
                {t.pinned ? (
                  <Icon name="pin" size={12} className="shrink-0 text-primary" />
                ) : (
                  <Icon name="chat" size={13} className="shrink-0 text-muted-foreground" />
                )}
                <span className="truncate text-sm text-foreground">{t.title}</span>
              </button>
              <span className="oka-tabular shrink-0 text-[11px] text-muted-foreground">
                {formatThreadDate(t.updatedAt)}
              </span>
              <button
                type="button"
                data-testid={`side-chat-delete-${t.id}`}
                aria-label={`删除 ${t.title}`}
                title="删除旁聊"
                onClick={() => setPendingDelete(t)}
                className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition hover:bg-background hover:text-destructive"
              >
                <Icon name="trash" size={13} />
              </button>
            </div>
          );
        })}
        {!filtered.length ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1 py-8 text-center">
            <p className="text-xs text-muted-foreground">
              {input.trim() ? `没有找到「${input.trim()}」，按 Enter 直接以此创建新旁聊` : "暂无历史旁聊，在上方输入话题开始"}
            </p>
          </div>
        ) : null}
      </div>

      {/* Footer full-history link */}
      <div className="flex items-center justify-between border-t border-border px-4 py-2.5">
        <span className="text-[11px] text-muted-foreground">
          共 {filtered.length} 个旁聊
        </span>
        <button
          type="button"
          data-testid="open-full-history-btn"
          onClick={openFullHistory}
          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium text-primary transition hover:bg-primary/10"
        >
          <span>查看完整会话历史</span>
          <Icon name="chevronRight" size={13} />
        </button>
      </div>

      {pendingDelete ? (
        <ModalShell
          role="alertdialog"
          testId="side-chat-delete-confirm"
          label="删除旁聊"
          onClose={() => setPendingDelete(null)}
          className="max-w-[360px]"
        >
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">删除旁聊</h3>
            <RoundButton icon="close" label="取消" onClick={() => setPendingDelete(null)} />
          </div>
          <div className="flex flex-col gap-4 p-5 text-xs text-muted-foreground">
            <p>确定删除「{pendingDelete.title}」吗？删除后无法恢复。</p>
            <div className="flex justify-end gap-2">
              <Pill label="取消" onClick={() => setPendingDelete(null)} />
              <Pill
                danger
                testId="side-chat-delete-confirm-btn"
                label="确认删除"
                onClick={() => {
                  const id = pendingDelete.id;
                  setPendingDelete(null);
                  void deleteThread(id);
                }}
              />
            </div>
          </div>
        </ModalShell>
      ) : null}
    </ModalShell>
  );
}
