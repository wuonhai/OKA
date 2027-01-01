import React, { useEffect, useRef, useState } from "react";
import { Pill } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { cn, formatTime } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import { api, getConnectionVersion } from "../../store/index.ts";
import { showToast } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

export function MemorySection() {
  const ws = useStore(workspaceStore);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [newPath, setNewPath] = useState("");
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const openSeqRef = useRef(0);
  const openAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      openAbortRef.current?.abort();
    };
  }, []);

  const loadSnapshots = async () => {
    const ver = getConnectionVersion();
    const res = await api.listMemorySnapshots();
    if (ver !== getConnectionVersion()) return;
    if (res.ok) workspaceStore.setState({ memorySnapshots: res.data ?? [] });
    else showToast(res.error);
  };

  const openDoc = async (path: string) => {
    const reqId = ++openSeqRef.current;
    const ver = getConnectionVersion();
    openAbortRef.current?.abort();
    const ctrl = new AbortController();
    openAbortRef.current = ctrl;
    const res = await api.readMemoryDoc(path, ctrl.signal);
    if (reqId !== openSeqRef.current || ver !== getConnectionVersion() || ctrl.signal.aborted) return;
    if (!res.ok) return showToast(res.error);
    setSelectedPath(res.data.summary?.path || res.data.path || path);
    setContent(res.data.content ?? "");
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">透明记忆 · Markdown 文档可查阅、修改与回滚</span>
        <div className="flex gap-1.5">
          <Pill
            label="立即反思"
            onClick={async () => {
              const r = await api.reflectMemory();
              showToast(r.ok ? r.data.summary || "已完成记忆整理" : r.error);
            }}
          />
          <Pill
            label="刷新列表"
            onClick={async () => {
              const r = await api.listMemoryDocs();
              if (r.ok) workspaceStore.setState({ memoryDocs: r.data ?? [] });
            }}
          />
        </div>
      </div>

      <div className="flex gap-2">
        <input
          value={newPath}
          onChange={(e) => setNewPath(e.target.value)}
          placeholder="新建文档路径，如 notes/profile.md"
          className="h-9 flex-1 rounded-xl bg-[#ededee] px-3 text-xs outline-none dark:bg-muted"
        />
        <Pill
          label="打开 / 新建"
          onClick={() => {
            if (!newPath.trim()) return;
            setSelectedPath(newPath.trim());
            setContent("");
            setNewPath("");
          }}
        />
      </div>

      <div className="flex flex-wrap gap-1.5">
        {ws.memoryDocs.map((doc) => (
          <button
            key={doc.path}
            type="button"
            onClick={() => void openDoc(doc.path)}
            className={`cursor-pointer rounded-full px-3 py-1.5 text-xs font-medium transition ${
              selectedPath === doc.path ? "bg-foreground text-background" : "bg-muted text-foreground"
            }`}
          >
            {doc.path} · v{doc.revision}
          </button>
        ))}
      </div>

      {selectedPath ? (
        <div className="animate-panel-in flex flex-col gap-2 rounded-2xl border border-border bg-card p-3.5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-xs font-semibold text-foreground">{selectedPath}</span>
            <div className="flex gap-1.5">
              <Pill
                danger
                label="删除"
                onClick={async () => {
                  const r = await api.deleteMemoryDoc(selectedPath);
                  if (r.ok) {
                    setSelectedPath(null);
                    const list = await api.listMemoryDocs();
                    if (list.ok) workspaceStore.setState({ memoryDocs: list.data ?? [] });
                  }
                }}
              />
              <Pill
                primary
                label="保存"
                onClick={async () => {
                  const r = await api.writeMemoryDoc(selectedPath, content);
                  if (r.ok) {
                    showToast("记忆已保存");
                    const list = await api.listMemoryDocs();
                    if (list.ok) workspaceStore.setState({ memoryDocs: list.data ?? [] });
                  } else showToast(r.error);
                }}
              />
            </div>
          </div>
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={9}
            className="oka-thin-scroll rounded-xl bg-muted p-3 font-mono text-xs leading-relaxed text-foreground outline-none"
          />
        </div>
      ) : null}

      <div className="rounded-2xl bg-[#ededee] dark:bg-muted">
        <button
          type="button"
          data-testid="memory-snapshots-toggle"
          aria-expanded={snapshotsOpen}
          onClick={() => {
            const next = !snapshotsOpen;
            setSnapshotsOpen(next);
            if (next) void loadSnapshots();
          }}
          className="flex w-full cursor-pointer items-center justify-between px-4 py-3 text-left text-xs font-semibold text-foreground"
        >
          <span>历史快照与回滚</span>
          <Icon
            name="chevronRight"
            size={14}
            className={cn("text-muted-foreground transition-transform duration-150", snapshotsOpen && "rotate-90")}
          />
        </button>
        {snapshotsOpen ? (
          <div className="animate-panel-in flex flex-col gap-2 border-t border-border/70 px-4 py-3">
            {ws.memorySnapshots.map((snap) => (
              <div key={snap.id} className="flex items-center justify-between gap-2 rounded-xl bg-background/80 px-3 py-2 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">{snap.reason || snap.label || snap.id}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {formatTime(snap.createdAt)} · {snap.docCount} 份文档
                  </div>
                </div>
                <Pill
                  disabled={rollingBackId === snap.id}
                  label={rollingBackId === snap.id ? "回滚中…" : "回滚"}
                  onClick={async () => {
                    setRollingBackId(snap.id);
                    try {
                      const r = await api.rollbackMemory(snap.id);
                      if (r.ok) {
                        showToast("已回滚到历史快照");
                        const list = await api.listMemoryDocs();
                        if (list.ok) workspaceStore.setState({ memoryDocs: list.data ?? [] });
                      } else showToast(r.error);
                    } finally {
                      setRollingBackId(null);
                    }
                  }}
                />
              </div>
            ))}
            {!ws.memorySnapshots.length ? (
              <p className="py-2 text-center text-xs text-muted-foreground">暂无记忆快照</p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
