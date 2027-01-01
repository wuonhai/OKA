import React, { useEffect, useRef, useState } from "react";
import { ContextMenu, type ContextMenuEntry, MENU_MOD } from "../../design/ContextMenu.tsx";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { GLASS_CLASS } from "../../design/glass.ts";
import { FileTypeIcon, Icon } from "../../design/icons.tsx";
import { cn, exportCsv, formatBytes, formatTime, isSafeResourceUrl, messageSummary } from "../../lib/utils.ts";
import { api, downloadArtifact, openArtifactPreview } from "../../store/index.ts";
import { openMediaViewer, showToast } from "../../store/uiStore.ts";
import type { Artifact, ChatMessage, DecisionCard, MessageBlock } from "../../types/index.ts";
import { DecisionCardView } from "./DecisionCardView.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";

type ToolCapsuleBlock = Extract<MessageBlock, { type: "tool_capsule" }>;
type FileMediaBlock = Extract<MessageBlock, { type: "artifact" | "image" | "video" }>;

function ToolDetails({ msg, capsules }: { msg: ChatMessage; capsules: ToolCapsuleBlock[] }) {
  const [open, setOpen] = useState(false);
  const isStreaming = msg.status === "streaming";
  const runningCapsule = isStreaming ? capsules.find((c) => c.state === "running") : undefined;
  const interruptedCapsule = !isStreaming ? capsules.find((c) => c.state === "running") : undefined;
  const failedCapsule = capsules.find((c) => c.state === "failed");
  const running = Boolean(runningCapsule) || isStreaming;
  const interrupted = Boolean(interruptedCapsule);
  const baseLabel =
    runningCapsule?.label ||
    failedCapsule?.label ||
    interruptedCapsule?.label ||
    capsules[0]?.label ||
    (running ? "思考中" : "已完成思考");
  const label = interrupted && !running && !failedCapsule ? `${baseLabel} · 已中断` : baseLabel;

  return (
    <div className="max-w-full">
      <button
        type="button"
        data-testid="tool-details-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-xl px-1.5 py-0.5 text-[12.5px] transition hover:bg-muted hover:text-foreground",
          interrupted && !running && !failedCapsule
            ? "text-amber-700 dark:text-amber-400"
            : "text-muted-foreground",
        )}
      >
        <Icon
          name={running ? "refresh" : failedCapsule || interrupted ? "close" : "check"}
          size={13}
          className={cn(
            "shrink-0",
            running && "animate-spin text-primary",
            failedCapsule && !running && "text-destructive",
            interrupted && !running && !failedCapsule && "text-amber-700 dark:text-amber-400",
          )}
        />
        <span className="truncate">{label}</span>
        <Icon
          name="chevronRight"
          size={12}
          className={cn("shrink-0 transition-transform duration-150", open && "rotate-90")}
        />
      </button>

      {open ? (
        <div
          data-testid="tool-details-panel"
          className="animate-panel-in mt-1 flex max-w-full flex-col gap-1.5 rounded-[16px] border border-border/60 bg-muted/85 px-3.5 py-2.5 text-xs"
        >
          {msg.thinking ? (
            <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
              {msg.thinking}
            </p>
          ) : null}
          {capsules.map((cap, i) => {
            const capRunning = isStreaming && cap.state === "running";
            const capInterrupted = !isStreaming && cap.state === "running";
            const capFailed = cap.state === "failed";
            return (
              <div
                key={`${cap.call_id ?? cap.callId ?? cap.tool_name}-${i}`}
                className="flex items-start gap-2 text-[11.5px] text-muted-foreground"
              >
                <Icon
                  name={capRunning ? "refresh" : capFailed || capInterrupted ? "close" : "check"}
                  size={12}
                  className={cn(
                    "mt-0.5 shrink-0",
                    capRunning && "animate-spin text-primary",
                    capFailed && "text-destructive",
                    capInterrupted && "text-amber-700 dark:text-amber-400",
                  )}
                />
                <div className="min-w-0 flex-1">
                  <span
                    className={cn(
                      "font-medium",
                      capInterrupted ? "text-amber-700 dark:text-amber-400" : "text-foreground",
                    )}
                  >
                    {cap.label}
                  </span>
                  {capInterrupted ? (
                    <span className="ml-1.5 rounded bg-amber-500/15 px-1.5 py-0 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                      已中断
                    </span>
                  ) : null}
                  {cap.detail ? <span className="ml-1.5 break-all">{cap.detail}</span> : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export const MessageItem = React.memo(function MessageItem({
  msg,
  replyToMsg,
  decisions,
  artifacts,
  showTime,
  highlighted,
  onQuote,
  onJumpToMessage,
}: {
  msg: ChatMessage;
  replyToMsg?: ChatMessage | null;
  decisions: DecisionCard[];
  artifacts: Artifact[];
  showTime: boolean;
  highlighted: boolean;
  onQuote: (msg: ChatMessage) => void;
  onJumpToMessage?: (messageId: string) => void;
}) {
  const isUser = msg.role === "user";
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; selectedText: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmSnapshotId, setConfirmSnapshotId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const openByArtifactId = (
    artifactId: string,
    fallback: { title: string; kind: Artifact["kind"]; mime: string; size: number },
  ) => {
    const found = artifacts.find((a) => a.id === artifactId);
    void openArtifactPreview(
      found ?? {
        id: artifactId,
        title: fallback.title,
        kind: fallback.kind,
        mime: fallback.mime,
        size: fallback.size,
        createdAt: msg.createdAt,
      },
    );
  };

  const toolCapsules = msg.blocks.filter((b): b is ToolCapsuleBlock => b.type === "tool_capsule");
  const hasToolDetails = Boolean(msg.thinking) || toolCapsules.length > 0;
  const contentBlocks = msg.blocks.filter((b) => b.type !== "tool_capsule");
  const fileMediaBlocks = contentBlocks.filter(
    (b): b is FileMediaBlock => b.type === "artifact" || b.type === "image" || b.type === "video",
  );
  const inlineBlocks = contentBlocks.filter(
    (b) => b.type !== "artifact" && b.type !== "image" && b.type !== "video",
  );

  const hasBubbleContent =
    inlineBlocks.length > 0 ||
    (msg.attachments?.length ?? 0) > 0 ||
    Boolean(isUser && replyToMsg) ||
    msg.status === "stopped" ||
    msg.status === "error";

  const hasMessageBody = hasBubbleContent || fileMediaBlocks.length > 0;
  const hasVisibleContent = hasToolDetails || hasMessageBody;
  if (!hasVisibleContent && msg.status === "streaming") return null;

  const copyWholeMessage = () => {
    void navigator.clipboard?.writeText(messageSummary(msg));
    setCopied(true);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopied(false);
    }, 1500);
    showToast("已复制消息");
  };

  const copyTsv = (headers: string[], rows: string[][]) => {
    const tsv = [headers, ...rows].map((r) => r.join("\t")).join("\n");
    void navigator.clipboard?.writeText(tsv);
    showToast("已复制 TSV");
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (!hasMessageBody) return;
    e.preventDefault();
    const sel = typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "";
    setCtxMenu({ x: e.clientX, y: e.clientY, selectedText: sel.trim() });
  };

  const handleRestoreSnapshot = async () => {
    if (!confirmSnapshotId) return;
    setRestoring(true);
    try {
      const res = await api.restoreSnapshot(confirmSnapshotId);
      if (res.ok) {
        showToast("已撤销修改并恢复写前快照");
        setConfirmSnapshotId(null);
      } else {
        showToast(res.error || "撤销修改失败");
      }
    } finally {
      setRestoring(false);
    }
  };

  const menuEntries: ContextMenuEntry[] = ctxMenu
    ? ctxMenu.selectedText
      ? [
          {
            id: "copy-selection",
            label: "复制选中内容",
            icon: "copy",
            shortcut: `${MENU_MOD}+C`,
            onSelect: () => {
              void navigator.clipboard?.writeText(ctxMenu.selectedText);
              showToast("已复制选中内容");
            },
          },
          {
            id: "copy-all",
            label: "复制整条消息",
            icon: "clipboard",
            onSelect: copyWholeMessage,
          },
          { type: "separator" },
          {
            id: "quote",
            label: "引用回复",
            icon: "quote",
            onSelect: () => onQuote(msg),
          },
        ]
      : [
          {
            id: "copy-content",
            label: "复制内容",
            icon: "copy",
            shortcut: `${MENU_MOD}+C`,
            onSelect: copyWholeMessage,
          },
          { type: "separator" },
          {
            id: "quote",
            label: "引用回复",
            icon: "quote",
            onSelect: () => onQuote(msg),
          },
        ]
    : [];

  const twoUpFiles = fileMediaBlocks.length === 2;

  const quickActions = hasMessageBody ? (
    <div
      data-testid="message-quick-actions"
      className={cn(
        "oka-quick-actions flex shrink-0 items-center gap-0.5 rounded-full border border-black/8 p-0.5 dark:border-white/12",
        GLASS_CLASS.quietPill,
        "self-end",
      )}
    >
      <button
        type="button"
        aria-label={copied ? "已复制" : "复制"}
        onClick={copyWholeMessage}
        className={cn(
          "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition hover:bg-black/6 active:scale-95 dark:hover:bg-white/10",
          copied ? "text-emerald-600 dark:text-emerald-400" : "text-foreground",
        )}
      >
        <Icon name={copied ? "check" : "copy"} size={14} />
        <span>{copied ? "已复制" : "复制"}</span>
      </button>
      <button
        type="button"
        aria-label="引用"
        onClick={() => onQuote(msg)}
        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-foreground transition hover:bg-black/6 active:scale-95 dark:hover:bg-white/10"
      >
        <Icon name="quote" size={14} />
        <span>引用</span>
      </button>
    </div>
  ) : null;

  const bubbleNode = hasBubbleContent ? (
    <div
      onContextMenu={handleContextMenu}
      className={cn(
        "flex max-w-full flex-col gap-2.5 rounded-[22px] px-4 py-2.5",
        isUser
          ? "max-w-[88%] bg-[#b7b2ab]/85 text-[#111112] sm:max-w-[82%] dark:bg-[#0074e8] dark:text-white"
          : "bg-[#e9eaeb] text-foreground dark:bg-[#252628]",
      )}
    >
      {isUser && replyToMsg ? (
        <button
          type="button"
          data-testid="message-quote-preview"
          onClick={() => onJumpToMessage?.(replyToMsg.id)}
          className="flex cursor-pointer items-center gap-1.5 rounded-xl bg-black/8 px-2.5 py-1.5 text-left text-xs transition hover:bg-black/12 dark:bg-white/15 dark:hover:bg-white/22"
        >
          <Icon name="quote" size={12} className="shrink-0 opacity-75" />
          <span className="line-clamp-2 break-words">{messageSummary(replyToMsg)}</span>
        </button>
      ) : null}

      {inlineBlocks.map((blk, idx) => {
        switch (blk.type) {
          case "text":
            return isUser ? (
              <p key={idx} className="whitespace-pre-wrap break-words text-[14.5px] leading-[1.6]">
                {blk.markdown}
              </p>
            ) : (
              <MarkdownContent key={idx} text={blk.markdown} />
            );
          case "table":
            return (
              <div key={idx} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">{blk.title || "数据表"}</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => copyTsv(blk.headers, blk.rows)}
                      className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10"
                    >
                      复制 TSV
                    </button>
                    <button
                      type="button"
                      onClick={() => exportCsv(blk.title || "table", blk.headers, blk.rows)}
                      className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] text-primary hover:bg-black/5 dark:hover:bg-white/10"
                    >
                      导出 CSV
                    </button>
                  </div>
                </div>
                <div className="oka-thin-scroll overflow-x-auto rounded-xl border border-border bg-card">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="bg-muted">
                      <tr>
                        {blk.headers.map((h, j) => (
                          <th key={j} className="whitespace-nowrap border-b border-border px-3 py-2 font-semibold">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {blk.rows.map((r, rIdx) => (
                        <tr key={rIdx} className="border-b border-border/60 last:border-b-0">
                          {r.map((c, cIdx) => (
                            <td key={cIdx} className="whitespace-nowrap px-3 py-1.5">{c}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          case "decision_ref": {
            const decId = blk.decision_id ?? blk.decisionId ?? "";
            const card = decisions.find((d) => d.decisionId === decId);
            if (!card) return null;
            return <DecisionCardView key={idx} card={card} />;
          }
          default:
            return null;
        }
      })}

      {msg.attachments?.length ? (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {msg.attachments.map((att) => (
            <span
              key={att.id}
              className="inline-flex items-center gap-1.5 rounded-lg bg-black/8 px-2 py-1 text-xs dark:bg-white/15"
            >
              <Icon name="clip" size={12} />
              <span className="max-w-[180px] truncate">{att.name}</span>
              <span className="opacity-70">{formatBytes(att.size)}</span>
            </span>
          ))}
        </div>
      ) : null}

      {msg.status === "stopped" ? (
        <span className="text-[11px] opacity-65">已停止生成</span>
      ) : msg.status === "error" ? (
        <span className="text-[11px] text-destructive">生成失败</span>
      ) : null}
    </div>
  ) : null;

  const filesNode = fileMediaBlocks.length ? (
    <div
      onContextMenu={handleContextMenu}
      className={cn(
        "grid gap-2",
        isUser ? "max-w-[88%] sm:max-w-[82%]" : "max-w-full",
        twoUpFiles ? "w-full grid-cols-1 sm:grid-cols-2" : "grid-cols-1",
      )}
    >
      {fileMediaBlocks.map((blk, idx) => {
        if (blk.type === "artifact") {
          const artId = blk.artifact_id ?? blk.artifactId ?? "";
          const found = artifacts.find((a) => a.id === artId);
          const artObj: Artifact = found ?? {
            id: artId,
            title: blk.title,
            kind: blk.kind,
            mime: blk.mime,
            size: blk.size,
            createdAt: msg.createdAt,
          };
          return (
            <div
              key={idx}
              className="oka-artifact-card flex items-center gap-2 rounded-2xl border border-border bg-card px-3 py-2.5 hover:bg-muted/70 hover:shadow-sm"
            >
              <button
                type="button"
                onClick={() => openByArtifactId(artId, blk)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
              >
                <FileTypeIcon filename={blk.title} size={30} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">{blk.title}</div>
                  <div className="text-xs text-muted-foreground">{formatBytes(blk.size)}</div>
                </div>
                <Icon name="chevronRight" size={14} className="text-muted-foreground" />
              </button>
              {blk.snapshot_id ? (
                <button
                  type="button"
                  data-testid="artifact-undo-snapshot"
                  aria-label="撤销修改"
                  title="撤销修改（恢复写前快照）"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmSnapshotId(blk.snapshot_id!);
                  }}
                  className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition hover:bg-muted hover:text-foreground"
                >
                  <Icon name="undo" size={15} />
                </button>
              ) : null}
              <button
                type="button"
                data-testid="artifact-quick-save"
                aria-label="快速保存"
                title="快速保存"
                onClick={(e) => {
                  e.stopPropagation();
                  void downloadArtifact(artObj);
                }}
                className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition hover:bg-muted hover:text-foreground"
              >
                <Icon name="download" size={15} />
              </button>
            </div>
          );
        }
        if (blk.type === "image") {
          if (!isSafeResourceUrl(blk.url, true)) return null;
          const artId = blk.artifact_id ?? blk.artifactId ?? "";
          return (
            <button
              key={idx}
              type="button"
              aria-label={blk.alt || "查看大图"}
              onClick={() =>
                openMediaViewer([{ src: blk.url, alt: blk.alt || "图片", artifactId: artId || undefined }], 0)
              }
              className="oka-artifact-card cursor-zoom-in overflow-hidden rounded-2xl border border-border bg-card"
            >
              <img
                src={blk.url}
                alt={blk.alt || "图片"}
                className="max-h-72 w-full object-contain"
              />
            </button>
          );
        }
        if (blk.type === "video") {
          if (!isSafeResourceUrl(blk.url, false)) return null;
          return (
            <video
              key={idx}
              src={blk.url}
              controls
              className="max-h-72 w-full rounded-2xl bg-black"
            />
          );
        }
        return null;
      })}
    </div>
  ) : null;

  return (
    <div
      data-message-id={msg.id}
      className={cn(
        "animate-bubble-in mx-auto flex w-full max-w-[768px] flex-col gap-1 px-4",
        highlighted && "animate-jump-highlight rounded-2xl py-1",
      )}
    >
      {showTime ? (
        <div className="py-2 text-center text-[11px] text-muted-foreground">
          {formatTime(msg.createdAt)}
        </div>
      ) : null}

      <div className={cn("group flex flex-col gap-1.5", isUser ? "items-end" : "items-start")}>
        {hasToolDetails ? <ToolDetails msg={msg} capsules={toolCapsules} /> : null}

        {isUser ? (
          <>
            {bubbleNode}
            {filesNode}
            {quickActions}
          </>
        ) : filesNode ? (
          <>
            {bubbleNode ? <div className="max-w-[88%] sm:max-w-[82%]">{bubbleNode}</div> : null}
            <div className="inline-flex max-w-full flex-col items-end gap-1 sm:flex-row sm:items-end sm:gap-2">
              <div className="min-w-0 max-w-full sm:max-w-[min(82%,calc(100%-132px))]">{filesNode}</div>
              {quickActions}
            </div>
          </>
        ) : (
          <div className="inline-flex max-w-full flex-col items-end gap-1 sm:flex-row sm:items-end sm:gap-2">
            <div className="min-w-0 max-w-full sm:max-w-[min(82%,calc(100%-132px))]">{bubbleNode}</div>
            {quickActions}
          </div>
        )}
      </div>

      {ctxMenu ? (
        <ContextMenu
          testId="message-context-menu"
          label="消息快捷菜单"
          x={ctxMenu.x}
          y={ctxMenu.y}
          entries={menuEntries}
          onClose={() => setCtxMenu(null)}
        />
      ) : null}

      {confirmSnapshotId ? (
        <ModalShell
          role="alertdialog"
          label="撤销修改"
          onClose={() => setConfirmSnapshotId(null)}
          className="max-w-[380px]"
        >
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">撤销修改</h3>
            <RoundButton icon="close" label="取消" onClick={() => setConfirmSnapshotId(null)} />
          </div>
          <div className="flex flex-col gap-4 p-5 text-xs text-muted-foreground">
            <p>确定将该文件恢复到写入前的快照状态吗？</p>
            <div className="flex justify-end gap-2">
              <Pill label="取消" onClick={() => setConfirmSnapshotId(null)} />
              <Pill
                danger
                disabled={restoring}
                label={restoring ? "恢复中…" : "确认撤销"}
                onClick={() => void handleRestoreSnapshot()}
              />
            </div>
          </div>
        </ModalShell>
      ) : null}
    </div>
  );
});
