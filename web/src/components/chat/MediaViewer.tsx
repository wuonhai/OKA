import React, { useEffect, useState } from "react";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { isSafeResourceUrl } from "../../lib/utils.ts";
import { chatStore, patchDraft } from "../../store/chatStore.ts";
import { downloadArtifact } from "../../store/index.ts";
import { type MediaViewerItem, uiStore } from "../../store/uiStore.ts";

export function MediaViewer({
  items,
  initialIndex,
  onClose,
}: {
  items: MediaViewerItem[];
  initialIndex: number;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(initialIndex);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    setIndex(Math.max(0, Math.min(items.length - 1, initialIndex)));
    setZoom(1);
  }, [initialIndex, items]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" && items.length > 1) {
        setIndex((i) => (i - 1 + items.length) % items.length);
        setZoom(1);
      } else if (e.key === "ArrowRight" && items.length > 1) {
        setIndex((i) => (i + 1) % items.length);
        setZoom(1);
      } else if (e.key === "+" || e.key === "=") {
        setZoom((z) => Math.min(4, +(z + 0.5).toFixed(1)));
      } else if (e.key === "-") {
        setZoom((z) => Math.max(1, +(z - 0.5).toFixed(1)));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items.length]);

  const current = items[index];
  if (!current || !isSafeResourceUrl(current.src, true)) return null;

  const discussInChat = () => {
    const tid = chatStore.getState().activeThreadId;
    patchDraft(tid, (p) => ({
      ...p,
      contextRefs: [
        ...p.contextRefs,
        {
          kind: "image",
          id: current.artifactId || current.alt || `img_${index}`,
          label: current.alt || "图片",
        },
      ],
    }));
    uiStore.setState({ route: "chat", mediaViewer: null });
  };

  return (
    <ModalShell
      testId="media-viewer"
      label={current.alt || "图片预览"}
      onClose={onClose}
      className="h-[88dvh] max-w-[980px] border-white/15 bg-[#121213] text-white"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-white">{current.alt || "图片"}</div>
          {items.length > 1 ? (
            <div className="text-[11px] text-white/60">
              {index + 1} / {items.length}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <RoundButton
            icon="zoomOut"
            label="缩小"
            disabled={zoom <= 1}
            onClick={() => setZoom((z) => Math.max(1, +(z - 0.5).toFixed(1)))}
            className="text-white hover:bg-white/12"
          />
          <button
            type="button"
            onClick={() => setZoom(1)}
            className="min-w-[44px] cursor-pointer rounded-full bg-white/10 px-2 py-1 text-center font-mono text-xs text-white hover:bg-white/20"
          >
            {Math.round(zoom * 100)}%
          </button>
          <RoundButton
            icon="zoomIn"
            label="放大"
            disabled={zoom >= 4}
            onClick={() => setZoom((z) => Math.min(4, +(z + 0.5).toFixed(1)))}
            className="text-white hover:bg-white/12"
          />
          <Pill
            label="在聊天中讨论"
            onClick={discussInChat}
            className="bg-white/14 text-white hover:bg-white/24"
          />
          {current.artifactId ? (
            <Pill
              icon="download"
              label="下载"
              onClick={() =>
                void downloadArtifact({
                  id: current.artifactId!,
                  title: current.alt || "image.png",
                  kind: "image",
                  mime: current.mime || "image/png",
                  size: 0,
                  createdAt: Date.now(),
                })
              }
              className="bg-white/14 text-white hover:bg-white/24"
            />
          ) : null}
          <RoundButton
            icon="close"
            label="关闭图片预览"
            onClick={onClose}
            className="text-white hover:bg-white/12"
          />
        </div>
      </div>

      <div className="oka-thin-scroll relative flex min-h-0 flex-1 items-center justify-center overflow-auto bg-black/50 p-4">
        {items.length > 1 ? (
          <RoundButton
            icon="chevronLeft"
            label="上一张"
            onClick={() => {
              setIndex((i) => (i - 1 + items.length) % items.length);
              setZoom(1);
            }}
            className="absolute left-3 top-1/2 z-10 -translate-y-1/2 bg-black/55 text-white hover:bg-black/75"
          />
        ) : null}

        <img
          src={current.src}
          alt={current.alt || "图片"}
          onClick={() => setZoom((z) => (z >= 2 ? 1 : 2))}
          style={{ transform: `scale(${zoom})`, transformOrigin: "center center" }}
          className="max-h-full max-w-full cursor-zoom-in rounded-lg object-contain transition-transform duration-150"
        />

        {items.length > 1 ? (
          <RoundButton
            icon="chevronRight"
            label="下一张"
            onClick={() => {
              setIndex((i) => (i + 1) % items.length);
              setZoom(1);
            }}
            className="absolute right-3 top-1/2 z-10 -translate-y-1/2 bg-black/55 text-white hover:bg-black/75"
          />
        ) : null}
      </div>
    </ModalShell>
  );
}
