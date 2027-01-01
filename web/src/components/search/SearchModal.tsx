import React, { useEffect, useState } from "react";
import { ModalShell } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { cn, formatThreadDate } from "../../lib/utils.ts";
import { chatStore } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { runSearch, selectThread } from "../../store/index.ts";
import { uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

export function SearchModal({ onClose }: { onClose: () => void }) {
  const ws = useStore(workspaceStore);
  const [query, setQuery] = useState(ws.searchQuery);
  const [activeIdx, setActiveIdx] = useState(0);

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
    selectThread(hit.threadId || "main");
    if (hit.messageId) chatStore.setState({ jumpMessageId: hit.messageId });
    uiStore.setState({ route: "chat", searchOpen: false });
  };

  return (
    <ModalShell testId="search-modal" label="全局搜索" onClose={onClose} className="max-w-[560px]">
      <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
        <Icon name="search" size={18} className="text-muted-foreground" />
        <input
          autoFocus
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
        <kbd className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">Esc</kbd>
      </div>

      <div className="oka-thin-scroll max-h-[360px] min-h-[120px] overflow-y-auto p-2">
        {ws.searching ? (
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
          <p className="py-8 text-center text-xs text-muted-foreground">
            {query.trim() ? "没有找到匹配的结果" : "输入关键词开始搜索"}
          </p>
        )}
      </div>
    </ModalShell>
  );
}
