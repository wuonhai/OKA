import React, { useEffect, useMemo, useState } from "react";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { FileTypeIcon, Icon } from "../../design/icons.tsx";
import { GlassSelect } from "../../design/Select.tsx";
import { cn, formatBytes, formatTime, isSafeResourceUrl } from "../../lib/utils.ts";
import { authStore } from "../../store/authStore.ts";
import { chatStore } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import {
  api,
  batchDeleteArtifacts,
  deleteArtifact,
  downloadArtifact,
  getConnectionVersion,
  openArtifactPreview,
  selectThread,
  toggleSpacePin,
} from "../../store/index.ts";
import { openMediaViewer, uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";
import type { Artifact } from "../../types/index.ts";

type SortKey = "newest" | "name" | "size";

export function LibraryView() {
  const ws = useStore(workspaceStore);
  const splitOpen = useStore(uiStore, (s) => s.splitOpen);
  const viewportWidth = useStore(uiStore, (s) => s.viewportWidth);
  const [source, setSource] = useState<"all" | "assistant" | "user">("all");
  const [kind, setKind] = useState<"all" | "file" | "sheet" | "media">("all");
  const [sortBy, setSortBy] = useState<SortKey>("newest");
  const [q, setQ] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmBatch, setConfirmBatch] = useState(false);

  useEffect(() => {
    if (!authStore.getState().connected) return;
    const ver = getConnectionVersion();
    void api.listArtifacts().then((res) => {
      if (ver !== getConnectionVersion()) return;
      if (res.ok && Array.isArray(res.data)) {
        workspaceStore.setState({ artifacts: res.data });
      }
    });
  }, []);

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    const list = ws.artifacts.filter((a) => {
      if (source !== "all" && (a.source ?? "assistant") !== source) return false;
      if (kind === "media" && a.kind !== "image" && a.kind !== "video") return false;
      if (kind === "file" && a.kind !== "file") return false;
      if (kind === "sheet" && a.kind !== "sheet") return false;
      if (query && !a.title.toLowerCase().includes(query) && !a.mime.toLowerCase().includes(query)) return false;
      return true;
    });
    return list.slice().sort((a, b) => {
      if (sortBy === "name") return a.title.localeCompare(b.title, "zh-CN");
      if (sortBy === "size") return b.size - a.size;
      return b.createdAt - a.createdAt;
    });
  }, [ws.artifacts, source, kind, sortBy, q]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openItem = (art: Artifact) => {
    if (selectMode) {
      toggleSelect(art.id);
      return;
    }
    if (art.kind === "image") {
      const images = filtered.filter((a) => a.kind === "image" && isSafeResourceUrl(a.previewUrl || a.downloadUrl || "", true));
      const targetUrl = art.previewUrl || art.downloadUrl;
      if (targetUrl && isSafeResourceUrl(targetUrl, true) && images.length) {
        const idx = Math.max(0, images.findIndex((i) => i.id === art.id));
        openMediaViewer(
          images.map((i) => ({
            src: (i.previewUrl || i.downloadUrl)!,
            alt: i.title,
            artifactId: i.id,
            mime: i.mime,
          })),
          idx,
        );
        return;
      }
    }
    void openArtifactPreview(art);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-6 py-4">
        <h1 className="text-lg font-bold text-foreground">资源库</h1>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 rounded-full bg-muted px-3 py-1.5">
            <Icon name="search" size={14} className="text-muted-foreground" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索文件名…"
              className="w-36 bg-transparent text-xs text-foreground outline-none"
            />
          </div>
          <GlassSelect
            aria-label="排序方式"
            value={sortBy}
            onChange={(v) => setSortBy(v as SortKey)}
            options={[
              { value: "newest", label: "最新" },
              { value: "name", label: "名称" },
              { value: "size", label: "大小" },
            ]}
            className="min-h-8 w-[96px] rounded-full bg-muted"
          />
          <div className="flex rounded-full bg-muted p-0.5 text-xs">
            {([
              ["all", "全部"],
              ["assistant", "模型生成"],
              ["user", "我上传"],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSource(id)}
                className={cn(
                  "cursor-pointer rounded-full px-2.5 py-1 font-medium transition",
                  source === id ? "bg-card text-foreground shadow-xs" : "text-muted-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {viewportWidth >= 980 ? (
            <Pill
              label={splitOpen ? "退出分屏" : "分屏对话"}
              icon="sidebar"
              onClick={() => uiStore.setState((p) => ({ splitOpen: !p.splitOpen }))}
            />
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-6 py-2">
        <div className="flex gap-1.5">
          {([
            ["all", "全部类型"],
            ["file", "文档"],
            ["sheet", "表格"],
            ["media", "影音"],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setKind(id)}
              className={cn(
                "cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition",
                kind === id ? "bg-foreground text-background" : "bg-muted text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {selectMode ? (
            <>
              <span className="text-xs text-muted-foreground">已选 {selectedIds.size} 项</span>
              <Pill
                label="全选"
                onClick={() => setSelectedIds(new Set(filtered.map((a) => a.id)))}
              />
              <Pill
                danger
                disabled={selectedIds.size === 0}
                label="批量删除"
                onClick={() => setConfirmBatch(true)}
              />
              <Pill
                label="完成"
                onClick={() => {
                  setSelectMode(false);
                  setSelectedIds(new Set());
                }}
              />
            </>
          ) : filtered.length ? (
            <Pill label="批量管理" onClick={() => setSelectMode(true)} />
          ) : null}
        </div>
      </div>

      <div className="oka-thin-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {filtered.length ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((art) => {
              const pinned = ws.pinnedSpaces.includes(art.id);
              const checked = selectedIds.has(art.id);
              return (
                <div
                  key={art.id}
                  className={cn(
                    "oka-artifact-card group flex flex-col gap-3 rounded-2xl border bg-card p-4 hover:shadow-sm",
                    checked ? "border-primary ring-1 ring-primary/40" : "border-border",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => openItem(art)}
                    className="flex cursor-pointer items-center gap-3 text-left"
                  >
                    {selectMode ? (
                      <span
                        className={cn(
                          "flex size-5 shrink-0 items-center justify-center rounded-md border",
                          checked ? "border-primary bg-primary text-white" : "border-border bg-background",
                        )}
                      >
                        {checked ? <Icon name="check" size={12} strokeWidth={2.8} /> : null}
                      </span>
                    ) : null}
                    <FileTypeIcon filename={art.title} size={34} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-foreground">{art.title}</div>
                      <div className="text-xs text-muted-foreground">
                        {formatBytes(art.size)} · {formatTime(art.createdAt)}
                      </div>
                    </div>
                  </button>
                  <div className="flex items-center justify-between border-t border-border/60 pt-2">
                    <span className="text-[11px] text-muted-foreground">
                      {art.source === "user" ? "用户上传" : "模型生成"}
                    </span>
                    <div className="flex items-center gap-1">
                      {art.threadId ? (
                        <button
                          type="button"
                          data-testid={`artifact-jump-${art.id}`}
                          aria-label="定位原对话"
                          title="定位原对话"
                          onClick={() => {
                            selectThread(art.threadId!);
                            chatStore.setState({ jumpMessageId: art.messageId ?? null });
                            uiStore.setState({ route: "chat", splitOpen: false });
                          }}
                          className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          <Icon name="chat" size={14} />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        aria-label={pinned ? "移出空间" : "固定到空间"}
                        title={pinned ? "移出空间" : "固定到空间"}
                        onClick={() => toggleSpacePin(art.id)}
                        className={cn(
                          "flex size-7 cursor-pointer items-center justify-center rounded-lg hover:bg-muted",
                          pinned ? "text-primary" : "text-muted-foreground",
                        )}
                      >
                        <Icon name="pin" size={14} />
                      </button>
                      <button
                        type="button"
                        aria-label="下载"
                        title="下载"
                        onClick={() => void downloadArtifact(art)}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Icon name="download" size={14} />
                      </button>
                      <button
                        type="button"
                        aria-label="删除"
                        title="删除"
                        onClick={() => void deleteArtifact(art.id)}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive"
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
            <Icon name="folder" size={32} />
            <p className="text-sm">暂无匹配的文件或产物</p>
          </div>
        )}
      </div>

      {confirmBatch ? (
        <ModalShell
          role="alertdialog"
          label="批量删除"
          onClose={() => setConfirmBatch(false)}
          className="max-w-[360px]"
        >
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">批量删除</h3>
            <RoundButton icon="close" label="取消" onClick={() => setConfirmBatch(false)} />
          </div>
          <div className="flex flex-col gap-4 p-5 text-xs text-muted-foreground">
            <p>确定删除选中的 {selectedIds.size} 个文件吗？此操作无法撤销。</p>
            <div className="flex justify-end gap-2">
              <Pill label="取消" onClick={() => setConfirmBatch(false)} />
              <Pill
                danger
                label="确认删除"
                onClick={async () => {
                  const ok = await batchDeleteArtifacts(Array.from(selectedIds));
                  if (ok) {
                    setConfirmBatch(false);
                    setSelectMode(false);
                    setSelectedIds(new Set());
                  }
                }}
              />
            </div>
          </div>
        </ModalShell>
      ) : null}
    </div>
  );
}
