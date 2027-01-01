import React, { useMemo, useState } from "react";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { cn, formatShortQuota, formatThreadDate } from "../../lib/utils.ts";
import { authStore, getAccountQuota } from "../../store/authStore.ts";
import { chatStore, MAIN_THREAD_ID } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import {
  createThread,
  deleteThread,
  logout,
  selectThread,
  updateThread,
} from "../../store/index.ts";
import type { ChatThread } from "../../types/index.ts";

export function SidebarAccountBadge() {
  const auth = useStore(authStore);
  const isAccount = auth.authMode === "account";
  const quota = getAccountQuota(auth);

  return (
    <div
      data-testid="sidebar-account-badge"
      className="flex items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3 py-2.5"
    >
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-semibold text-foreground">
          {isAccount
            ? auth.authInfo?.username || "云端账号"
            : auth.connected ? "本地 BYOK 模式" : "本机直连 BYOK"}
        </div>
        <div className="oka-tabular truncate text-[11px] text-muted-foreground">
          {isAccount ? formatShortQuota(quota) : "模型与配置位于设置中"}
        </div>
      </div>
      {isAccount ? (
        !auth.isEmbed ? (
          <button
            type="button"
            onClick={() => void logout()}
            className="shrink-0 cursor-pointer rounded-full bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground hover:opacity-80"
          >
            退出登录
          </button>
        ) : null
      ) : (
        <button
          type="button"
          onClick={() => authStore.setState({ authScreenVisible: true, authError: null })}
          className="shrink-0 cursor-pointer rounded-full bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground hover:opacity-80"
        >
          登录账号
        </button>
      )}
    </div>
  );
}

export const ThreadsPanel = React.memo(function ThreadsPanel({
  onSelect,
  onClose,
}: {
  onSelect?: () => void;
  onClose?: () => void;
}) {
  const threads = useStore(chatStore, (s) => s.threads);
  const activeThreadId = useStore(chatStore, (s) => s.activeThreadId);
  const [showArchived, setShowArchived] = useState(false);
  const [searchQ, setSearchQ] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [pendingDelete, setPendingDelete] = useState<ChatThread | null>(null);

  const list = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return threads
      .filter((t) => Boolean(t.archived) === showArchived)
      .filter((t) => !q || t.title.toLowerCase().includes(q))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
  }, [threads, showArchived, searchQ]);

  const handleSelect = (id: string) => {
    selectThread(id);
    onSelect?.();
  };

  return (
    <div className="animate-panel-in flex h-full w-full flex-col bg-background px-2.5 py-3">
      <div className="mb-2 flex items-center justify-between px-1.5">
        <span className="text-sm font-semibold text-foreground">聊天</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label={showArchived ? "查看旁聊" : "查看归档"}
            title={showArchived ? "查看旁聊" : "查看已归档"}
            onClick={() => setShowArchived((v) => !v)}
            className={cn(
              "flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground",
              showArchived && "bg-muted text-foreground",
            )}
          >
            <Icon name="archive" size={14} />
          </button>
          <button
            type="button"
            aria-label="新建旁聊"
            title="新建旁聊 (Ctrl+Shift+O)"
            onClick={() => void createThread().then(() => onSelect?.())}
            className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="newChat" size={14} />
          </button>
          {onClose ? (
            <button
              type="button"
              data-testid="threads-collapse-btn"
              aria-label="收起聊天列表"
              title="收起聊天列表"
              onClick={onClose}
              className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="chevronLeft" size={15} />
            </button>
          ) : null}
        </div>
      </div>

      <div className="mb-2 flex items-center gap-1.5 rounded-xl bg-muted/80 px-2.5 py-1.5">
        <Icon name="search" size={13} className="shrink-0 text-muted-foreground" />
        <input
          data-testid="threads-search"
          value={searchQ}
          onChange={(e) => setSearchQ(e.target.value)}
          placeholder="筛选会话…"
          className="h-5 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
        />
        {searchQ ? (
          <button
            type="button"
            aria-label="清空筛选"
            onClick={() => setSearchQ("")}
            className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-card hover:text-foreground"
          >
            <Icon name="close" size={11} />
          </button>
        ) : null}
      </div>

      <button
        type="button"
        onClick={() => handleSelect(MAIN_THREAD_ID)}
        className={cn(
          "mb-2 flex h-9 w-full cursor-pointer items-center gap-2 rounded-xl px-3 text-left text-sm transition",
          activeThreadId === MAIN_THREAD_ID
            ? "bg-muted font-medium text-foreground"
            : "text-foreground/85 hover:bg-muted/60",
        )}
      >
        <Icon name="chat" size={15} />
        <span className="flex-1 truncate">主聊天</span>
      </button>

      <div className="mb-1 px-2.5 text-[11px] font-medium text-muted-foreground">
        {showArchived ? "已归档" : "旁聊"}
      </div>

      <div className="oka-thin-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto pb-2">
        {list.map((t) => {
          const active = activeThreadId === t.id;
          return (
            <div
              key={t.id}
              className={cn(
                "group relative flex min-h-9 items-center rounded-xl px-2.5 py-1 text-sm transition",
                active ? "bg-muted font-medium text-foreground" : "text-foreground/85 hover:bg-muted/60",
              )}
            >
              {editingId === t.id ? (
                <input
                  autoFocus
                  value={editingTitle}
                  onChange={(e) => setEditingTitle(e.target.value)}
                  onBlur={() => {
                    if (editingTitle.trim()) void updateThread(t.id, { title: editingTitle.trim() });
                    setEditingId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      if (editingTitle.trim()) void updateThread(t.id, { title: editingTitle.trim() });
                      setEditingId(null);
                    } else if (e.key === "Escape") {
                      setEditingId(null);
                    }
                  }}
                  className="h-7 w-full rounded-lg bg-card px-2 text-xs text-foreground outline-none ring-1 ring-primary"
                />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => handleSelect(t.id)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                  >
                    {t.pinned ? <Icon name="pin" size={11} className="shrink-0 text-primary" /> : null}
                    <span className="truncate text-[13px]">{t.title}</span>
                  </button>
                  <span className="ml-1 shrink-0 text-[10px] text-muted-foreground sm:group-hover:hidden sm:group-focus-within:hidden">
                    {formatThreadDate(t.updatedAt)}
                  </span>
                  <div className="ml-1 flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
                    <button
                      type="button"
                      aria-label={t.pinned ? "取消置顶" : "置顶"}
                      title={t.pinned ? "取消置顶" : "置顶"}
                      onClick={() => void updateThread(t.id, { pinned: !t.pinned })}
                      className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-card hover:text-foreground"
                    >
                      <Icon name="pin" size={12} />
                    </button>
                    <button
                      type="button"
                      aria-label="重命名"
                      title="重命名"
                      onClick={() => { setEditingId(t.id); setEditingTitle(t.title); }}
                      className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-card hover:text-foreground"
                    >
                      <Icon name="newChat" size={12} />
                    </button>
                    <button
                      type="button"
                      aria-label={t.archived ? "恢复" : "归档"}
                      title={t.archived ? "恢复" : "归档"}
                      onClick={() => void updateThread(t.id, { archived: !t.archived })}
                      className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-card hover:text-foreground"
                    >
                      <Icon name="archive" size={12} />
                    </button>
                    <button
                      type="button"
                      data-testid={`thread-delete-${t.id}`}
                      aria-label={`删除 ${t.title}`}
                      title="删除"
                      onClick={() => setPendingDelete(t)}
                      className="flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-card hover:text-destructive"
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })}
        {!list.length ? (
          <p className="px-3 py-4 text-center text-xs text-muted-foreground">
            {searchQ.trim() ? "未找到匹配的旁聊" : showArchived ? "暂无已归档对话" : "暂无旁聊"}
          </p>
        ) : null}
      </div>

      <SidebarAccountBadge />

      {pendingDelete ? (
        <ModalShell
          role="alertdialog"
          testId="thread-delete-confirm"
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
                testId="thread-delete-confirm-btn"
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
    </div>
  );
});
