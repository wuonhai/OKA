import React, { useEffect, useState } from "react";
import { ModalShell } from "../../design/controls.tsx";
import { Icon, type IconName } from "../../design/icons.tsx";
import { cn, formatThreadDate } from "../../lib/utils.ts";
import { authStore, getSettingsVisibility } from "../../store/authStore.ts";
import { chatStore } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { openArtifactPreview, runSearch, selectThread } from "../../store/index.ts";
import { openSettings, type SettingsSectionId, uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

const QUICK_JUMPS: Array<{
  label: string;
  icon: IconName;
  requiresSection?: SettingsSectionId;
  action: () => void;
}> = [
  { label: "设置", icon: "settings", requiresSection: "appearance", action: () => openSettings("appearance") },
  { label: "模型", icon: "cpu", requiresSection: "models", action: () => openSettings("models") },
  { label: "连接器", icon: "plug", requiresSection: "connectors", action: () => openSettings("connectors") },
  { label: "技能", icon: "sparkles", requiresSection: "skills", action: () => openSettings("skills") },
  { label: "目标", icon: "goal", action: () => uiStore.setState({ route: "goals", searchOpen: false }) },
  { label: "资源库", icon: "library", action: () => uiStore.setState({ route: "library", searchOpen: false }) },
];

export function SearchModal({ onClose }: { onClose: () => void }) {
  const ws = useStore(workspaceStore);
  const auth = useStore(authStore);
  const threads = useStore(chatStore, (s) => s.threads);
  const [query, setQuery] = useState(ws.searchQuery);
  const [activeIdx, setActiveIdx] = useState(0);
  const vis = getSettingsVisibility(auth);
  const visibleJumps = QUICK_JUMPS.filter((j) => !j.requiresSection || vis.all.has(j.requiresSection));

  useEffect(() => {
    const t = setTimeout(() => {
      void runSearch(query);
    }, 180);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [ws.searchHits.length]);

  const pick = (idx: number) => {
    const hit = ws.searchHits[idx];
    if (!hit) return;
    if (hit.resourceId) {
      const existing = ws.artifacts.find((a) => a.id === hit.resourceId);
      uiStore.setState({ searchOpen: false });
      void openArtifactPreview(
        existing ?? {
          id: hit.resourceId,
          title: hit.title,
          kind: hit.type === "sheet" ? "sheet" : hit.type === "image" ? "image" : hit.type === "video" ? "video" : "file",
          mime: "",
          size: 0,
          createdAt: hit.updatedAt || Date.now(),
        },
      );
      return;
    }
    selectThread(hit.threadId || "main");
    if (hit.messageId) chatStore.setState({ jumpMessageId: hit.messageId });
    uiStore.setState({ route: "chat", searchOpen: false });
  };

  const recentThreads = threads
    .filter((t) => !t.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 5);
  const recentArtifacts = ws.artifacts
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 4);

  return (
    <ModalShell testId="search-modal" label="全局搜索" onClose={onClose} className="max-w-[560px]">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <Icon name="search" size={18} className="shrink-0 text-muted-foreground" />
        <input
          autoFocus
          data-testid="search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActiveIdx((i) => Math.min(Math.max(0, ws.searchHits.length - 1), i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActiveIdx((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(activeIdx);
            }
          }}
          placeholder="搜索对话、消息、文档与记忆…"
          className="h-8 flex-1 bg-transparent text-sm text-foreground outline-none"
        />
        {query ? (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => setQuery("")}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="close" size={14} />
          </button>
        ) : null}
        <button
          type="button"
          aria-label="关闭搜索"
          onClick={onClose}
          className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Icon name="close" size={15} />
        </button>
      </div>

      <div className="oka-thin-scroll max-h-[380px] min-h-[160px] overflow-y-auto p-3">
        {!query.trim() ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <span className="px-1 text-[11px] font-semibold text-muted-foreground">快捷跳转</span>
              <div className="flex flex-wrap gap-1.5">
                {visibleJumps.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    onClick={chip.action}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-muted px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-black/10 dark:hover:bg-white/12"
                  >
                    <Icon name={chip.icon} size={13} className="text-muted-foreground" />
                    <span>{chip.label}</span>
                  </button>
                ))}
              </div>
            </div>

            {recentThreads.length ? (
              <div className="flex flex-col gap-1">
                <span className="px-1 text-[11px] font-semibold text-muted-foreground">最近会话</span>
                {recentThreads.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      selectThread(t.id);
                      uiStore.setState({ route: "chat", searchOpen: false });
                    }}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition hover:bg-muted"
                  >
                    <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                      <Icon name="chat" size={13} className="shrink-0 text-muted-foreground" />
                      <span className="truncate">{t.title}</span>
                    </span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">{formatThreadDate(t.updatedAt)}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {recentArtifacts.length ? (
              <div className="flex flex-col gap-1">
                <span className="px-1 text-[11px] font-semibold text-muted-foreground">最近资源</span>
                {recentArtifacts.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => {
                      uiStore.setState({ searchOpen: false });
                      void openArtifactPreview(a);
                    }}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition hover:bg-muted"
                  >
                    <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                      <Icon name="doc" size={13} className="shrink-0 text-muted-foreground" />
                      <span className="truncate">{a.title}</span>
                    </span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">{formatThreadDate(a.createdAt)}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : ws.searching ? (
          <p className="py-8 text-center text-xs text-muted-foreground">搜索中…</p>
        ) : ws.searchHits.length ? (
          ws.searchHits.map((hit, idx) => (
            <button
              key={`${hit.type}-${hit.threadId}-${hit.messageId ?? hit.resourceId ?? idx}`}
              type="button"
              onClick={() => pick(idx)}
              className={cn(
                "flex w-full cursor-pointer items-start justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition",
                idx === activeIdx ? "bg-muted" : "hover:bg-muted/60",
              )}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                    {hit.type}
                  </span>
                  <span className="truncate text-sm font-medium text-foreground">{hit.title}</span>
                </div>
                {hit.snippet ? (
                  <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{hit.snippet}</p>
                ) : null}
              </div>
              <span className="shrink-0 text-[10px] text-muted-foreground">{formatThreadDate(hit.updatedAt)}</span>
            </button>
          ))
        ) : (
          <p className="py-8 text-center text-xs text-muted-foreground">没有找到匹配的结果</p>
        )}
      </div>
    </ModalShell>
  );
}
