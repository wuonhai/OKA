import React from "react";
import { FileTypeIcon, Icon } from "../../design/icons.tsx";
import { cn, exportCsv, formatBytes, formatTime, isSafeResourceUrl, messageSummary } from "../../lib/utils.ts";
import { downloadArtifact, openArtifactPreview, toggleReaction } from "../../store/index.ts";
import { showToast } from "../../store/uiStore.ts";
import type { Artifact, ChatMessage, DecisionCard } from "../../types/index.ts";
import { DecisionCardView } from "./DecisionCardView.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";

const REACTIONS = ["👍", "❤️", "😂", "👀", "⭐"];

export const MessageItem = React.memo(function MessageItem({
  msg,
  decisions,
  artifacts,
  showTime,
  highlighted,
  onQuote,
}: {
  msg: ChatMessage;
  decisions: DecisionCard[];
  artifacts: Artifact[];
  showTime: boolean;
  highlighted: boolean;
  onQuote: (msg: ChatMessage) => void;
}) {
  const isUser = msg.role === "user";

  const openByArtifactId = (artifactId: string, fallback: { title: string; kind: Artifact["kind"]; mime: string; size: number }) => {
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

  // Hide tool capsules & thinking blocks in stream body — Dynamic Island owns 3-level progressive trace disclosure!
  const visibleBlocks = msg.blocks.filter((b) => b.type !== "tool_capsule");
  const hasVisibleContent = visibleBlocks.length > 0 || (msg.attachments?.length ?? 0) > 0;
  if (!hasVisibleContent && msg.status === "streaming") return null;

  return (
    <div
      data-message-id={msg.id}
      className={cn(
        "mx-auto flex w-full max-w-[768px] flex-col gap-1 px-4",
        highlighted && "rounded-2xl bg-primary/8 py-1 transition-colors",
      )}
    >
      {showTime ? (
        <div className="py-2 text-center text-[11px] text-muted-foreground">
          {formatTime(msg.createdAt)}
        </div>
      ) : null}

      <div className={cn("group flex flex-col gap-1", isUser ? "items-end" : "items-start")}>
        <div
          className={cn(
            "flex max-w-[88%] flex-col gap-2.5 rounded-[22px] px-4 py-2.5 sm:max-w-[82%]",
            isUser
              ? "bg-[#b7b2ab]/85 text-[#111112] dark:bg-[#0074e8] dark:text-white"
              : "bg-[#e9eaeb] text-foreground dark:bg-[#252628]",
          )}
        >
          {visibleBlocks.map((blk, idx) => {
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
                      <button
                        type="button"
                        onClick={() => exportCsv(blk.title || "table", blk.headers, blk.rows)}
                        className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] text-primary hover:bg-black/5 dark:hover:bg-white/10"
                      >
                        导出 CSV
                      </button>
                    </div>
                    <div className="oka-thin-scroll overflow-x-auto rounded-xl border border-border bg-card">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead className="bg-muted">
                          <tr>
                            {blk.headers.map((h, j) => (
                              <th key={j} className="border-b border-border px-3 py-2 font-semibold whitespace-nowrap">{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {blk.rows.map((r, rIdx) => (
                            <tr key={rIdx} className="border-b border-border/60 last:border-b-0">
                              {r.map((c, cIdx) => (
                                <td key={cIdx} className="px-3 py-1.5 whitespace-nowrap">{c}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              case "artifact": {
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
                    className="flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 transition hover:bg-muted/70"
                  >
                    <button
                      type="button"
                      onClick={() => openByArtifactId(artId, blk)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
                    >
                      <FileTypeIcon filename={blk.title} size={28} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-foreground">{blk.title}</div>
                        <div className="text-xs text-muted-foreground">{formatBytes(blk.size)}</div>
                      </div>
                      <Icon name="chevronRight" size={14} className="text-muted-foreground" />
                    </button>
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
              case "image": {
                if (!isSafeResourceUrl(blk.url, true)) return null;
                const artId = blk.artifact_id ?? blk.artifactId ?? "";
                return (
                  <img
                    key={idx}
                    src={blk.url}
                    alt={blk.alt || "图片"}
                    onClick={() => openByArtifactId(artId, { title: blk.alt || "image.png", kind: "image", mime: "image/png", size: 0 })}
                    className="max-h-72 cursor-pointer rounded-xl object-contain"
                  />
                );
              }
              case "video":
                if (!isSafeResourceUrl(blk.url, false)) return null;
                return (
                  <video
                    key={idx}
                    src={blk.url}
                    controls
                    className="max-h-72 w-full rounded-xl bg-black"
                  />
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

        {/* Reactions & subtle hover action bar */}
        <div className={cn("flex items-center gap-1 px-1", isUser ? "flex-row-reverse" : "flex-row")}>
          {msg.reactions?.filter((r) => r.count > 0).map((r) => (
            <button
              key={r.emoji}
              type="button"
              onClick={() => void toggleReaction(msg.id, r.emoji)}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition",
                r.reactedByMe
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border bg-card text-muted-foreground hover:bg-muted",
              )}
            >
              <span>{r.emoji}</span>
              <span>{r.count}</span>
            </button>
          ))}

          <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            <button
              type="button"
              aria-label="复制"
              title="复制"
              onClick={() => {
                void navigator.clipboard?.writeText(messageSummary(msg));
                showToast("已复制消息");
              }}
              className="cursor-pointer rounded-full p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="copy" size={13} />
            </button>
            <button
              type="button"
              aria-label="引用"
              title="引用"
              onClick={() => onQuote(msg)}
              className="cursor-pointer rounded-full p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="quote" size={13} />
            </button>
            {REACTIONS.slice(0, 3).map((em) => (
              <button
                key={em}
                type="button"
                aria-label={`回应 ${em}`}
                onClick={() => void toggleReaction(msg.id, em)}
                className="cursor-pointer rounded-full px-1 py-0.5 text-xs hover:bg-muted"
              >
                {em}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
});
