import React, { useEffect, useMemo, useState } from "react";
import { FileTypeIcon, Icon } from "../../design/icons.tsx";
import { cn, formatBytes, formatTime } from "../../lib/utils.ts";
import { authStore } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { api, deleteArtifact, downloadArtifact, getConnectionVersion, openArtifactPreview, toggleSpacePin } from "../../store/index.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

export function LibraryView() {
  const ws = useStore(workspaceStore);
  const [source, setSource] = useState<"all" | "assistant" | "user">("all");
  const [kind, setKind] = useState<"all" | "file" | "sheet" | "media">("all");
  const [q, setQ] = useState("");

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
    return ws.artifacts.filter((a) => {
      if (source !== "all" && (a.source ?? "assistant") !== source) return false;
      if (kind === "media" && a.kind !== "image" && a.kind !== "video") return false;
      if (kind === "file" && a.kind !== "file") return false;
      if (kind === "sheet" && a.kind !== "sheet") return false;
      if (query && !a.title.toLowerCase().includes(query) && !a.mime.toLowerCase().includes(query)) return false;
      return true;
    });
  }, [ws.artifacts, source, kind, q]);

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
              className="w-40 bg-transparent text-xs text-foreground outline-none"
            />
          </div>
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
        </div>
      </div>

      <div className="flex gap-1.5 border-b border-border px-6 py-2">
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

      <div className="oka-thin-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {filtered.length ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((art) => {
              const pinned = ws.pinnedSpaces.includes(art.id);
              return (
                <div
                  key={art.id}
                  className="group flex flex-col gap-3 rounded-2xl border border-border bg-card p-4 transition hover:shadow-sm"
                >
                  <button
                    type="button"
                    onClick={() => void openArtifactPreview(art)}
                    className="flex cursor-pointer items-center gap-3 text-left"
                  >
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
                      <button
                        type="button"
                        title={pinned ? "移出空间" : "固定到空间"}
                        onClick={() => toggleSpacePin(art.id)}
                        className={cn(
                          "cursor-pointer rounded-lg p-1.5 hover:bg-muted",
                          pinned ? "text-primary" : "text-muted-foreground",
                        )}
                      >
                        <Icon name="pin" size={14} />
                      </button>
                      <button
                        type="button"
                        title="下载"
                        onClick={() => void downloadArtifact(art)}
                        className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Icon name="download" size={14} />
                      </button>
                      <button
                        type="button"
                        title="删除"
                        onClick={() => void deleteArtifact(art.id)}
                        className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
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
    </div>
  );
}
