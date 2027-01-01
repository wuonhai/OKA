import React, { useMemo, useState } from "react";
import { GLASS_CLASS } from "../../design/glass.ts";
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
  updateRouting,
  updateThread,
} from "../../store/index.ts";
import { getActiveModelRef, settingsStore } from "../../store/settingsStore.ts";
import { openByokModal, openSettings, showToast } from "../../store/uiStore.ts";

export function SidebarAccountBadge() {
  const auth = useStore(authStore);
  const settings = useStore(settingsStore);
  const [menuOpen, setMenuOpen] = useState(false);

  const isAccount = auth.authMode === "account";
  const quota = getAccountQuota(auth);
  const active = getActiveModelRef(settings);

  const selectable = useMemo(() => {
    const rows: Array<{ providerId: string; providerName: string; modelId: string; label: string; isPrimary: boolean }> = [];
    for (const p of settings.providers) {
      if (!p.enabled) continue;
      for (const m of p.models) {
        rows.push({
          providerId: p.id,
          providerName: p.name,
          modelId: m.id,
          label: m.label || m.id,
          isPrimary: active?.provider.id === p.id && active?.modelId === m.id,
        });
      }
    }
    return rows;
  }, [settings.providers, active]);

  return (
    <div
      data-testid="sidebar-account-badge"
      className="relative flex flex-col gap-1.5 rounded-2xl border border-border bg-card p-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
          {isAccount
            ? auth.authInfo?.username || "云端账号"
            : auth.connected ? "本地 BYOK 模式" : "本机直连 BYOK"}
        </span>
        {isAccount ? (
          !auth.isEmbed ? (
            <button
              type="button"
              onClick={() => void logout()}
              className="shrink-0 cursor-pointer rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-foreground hover:opacity-80"
            >
              退出登录
            </button>
          ) : null
        ) : (
          <button
            type="button"
            onClick={() => authStore.setState({ authScreenVisible: true, authError: null })}
            className="shrink-0 cursor-pointer rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-foreground hover:opacity-80"
          >
            登录账号
          </button>
        )}
      </div>

      {isAccount ? (
        <span className="truncate text-[11px] text-muted-foreground">
          {formatShortQuota(quota)}
        </span>
      ) : (
        <div className="relative">
          <button
            type="button"
            data-testid="sidebar-model-switcher"
            onClick={() => setMenuOpen((v) => !v)}
            className="flex h-7 w-full cursor-pointer items-center justify-between gap-1.5 rounded-lg bg-muted/80 px-2 text-[11px] font-medium text-foreground hover:bg-muted"
          >
            <span className="min-w-0 flex-1 truncate text-left">
              {active ? active.modelId : "未配置模型 · 点击配置"}
            </span>
            <Icon name="chevronDown" size={13} className="text-muted-foreground" />
          </button>

          {menuOpen ? (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
              <div
                className={cn(
                  "animate-pop-in absolute bottom-9 left-0 z-50 flex w-[228px] flex-col gap-0.5 rounded-2xl border border-white/25 p-1.5 dark:border-white/12",
                  GLASS_CLASS.menu,
                )}
              >
                <div className="oka-thin-scroll max-h-48 overflow-y-auto">
                  {selectable.map((item) => (
                    <button
                      key={`${item.providerId}:${item.modelId}`}
                      type="button"
                      onClick={async () => {
                        setMenuOpen(false);
                        if (!item.isPrimary) {
                          const r = await updateRouting({
                            ...(settings.routing ?? {}),
                            primary: { providerId: item.providerId, modelId: item.modelId },
                            planner: { providerId: item.providerId, modelId: item.modelId },
                          });
                          if (r.ok) showToast(`已切换为 ${item.modelId}`);
                          else showToast(r.error);
                        }
                      }}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left hover:bg-black/6 dark:hover:bg-white/10"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-foreground">{item.label}</div>
                        <div className="truncate text-[10px] text-muted-foreground">{item.providerName}</div>
                      </div>
                      {item.isPrimary ? <Icon name="check" size={13} className="text-primary" /> : null}
                    </button>
                  ))}
                </div>
                {selectable.length ? <hr className="my-1 border-border" /> : null}
                {active ? (
                  <button
                    type="button"
                    onClick={() => { setMenuOpen(false); openByokModal(active.provider); }}
                    className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 text-xs font-medium text-foreground hover:bg-black/6 dark:hover:bg-white/10"
                  >
                    <Icon name="cpu" size={13} />
                    <span>编辑当前供应商…</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => { setMenuOpen(false); openByokModal(null); }}
                  className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 text-xs font-medium text-foreground hover:bg-black/6 dark:hover:bg-white/10"
                >
                  <Icon name="plus" size={13} />
                  <span>添加 / 探索模型…</span>
                </button>
                <button
                  type="button"
                  onClick={() => { setMenuOpen(false); openSettings("models"); }}
                  className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 text-xs font-medium text-foreground hover:bg-black/6 dark:hover:bg-white/10"
                >
                  <Icon name="settings" size={13} />
                  <span>打开模型中心</span>
                </button>
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}

export const ThreadsPanel = React.memo(function ThreadsPanel({ onSelect }: { onSelect?: () => void }) {
  const threads = useStore(chatStore, (s) => s.threads);
  const activeThreadId = useStore(chatStore, (s) => s.activeThreadId);
  const [showArchived, setShowArchived] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  const list = useMemo(() => {
    return threads
      .filter((t) => Boolean(t.archived) === showArchived)
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
  }, [threads, showArchived]);

  const handleSelect = (id: string) => {
    selectThread(id);
    onSelect?.();
  };

  return (
    <div className="flex h-full w-full flex-col bg-background px-2.5 py-3">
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
        </div>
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
                "group relative flex h-9 items-center rounded-xl px-2.5 text-sm transition",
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
                  <span className="ml-1 shrink-0 text-[10px] text-muted-foreground group-hover:hidden">
                    {formatThreadDate(t.updatedAt)}
                  </span>
                  <div className="ml-1 hidden shrink-0 items-center gap-0.5 group-hover:flex">
                    <button
                      type="button"
                      title={t.pinned ? "取消置顶" : "置顶"}
                      onClick={() => void updateThread(t.id, { pinned: !t.pinned })}
                      className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-card hover:text-foreground"
                    >
                      <Icon name="pin" size={12} />
                    </button>
                    <button
                      type="button"
                      title="重命名"
                      onClick={() => { setEditingId(t.id); setEditingTitle(t.title); }}
                      className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-card hover:text-foreground"
                    >
                      <Icon name="newChat" size={12} />
                    </button>
                    <button
                      type="button"
                      title={t.archived ? "恢复" : "归档"}
                      onClick={() => void updateThread(t.id, { archived: !t.archived })}
                      className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-card hover:text-foreground"
                    >
                      <Icon name="archive" size={12} />
                    </button>
                    <button
                      type="button"
                      title="删除"
                      onClick={() => void deleteThread(t.id)}
                      className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-card hover:text-destructive"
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
            {showArchived ? "暂无已归档对话" : "暂无旁聊"}
          </p>
        ) : null}
      </div>

      <SidebarAccountBadge />
    </div>
  );
});
