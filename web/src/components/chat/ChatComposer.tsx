import React, { useEffect, useMemo, useRef, useState } from "react";
import { ContextMenu, type ContextMenuEntry, MENU_MOD } from "../../design/ContextMenu.tsx";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon } from "../../design/icons.tsx";
import { cn, formatBytes, messageSummary } from "../../lib/utils.ts";
import {
  chatStore,
  getActiveThreadData,
  getThreadDraft,
  isThreadAwaitingReply,
  isThreadGenerating,
  MAIN_THREAD_ID,
  patchDraft,
} from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { createThread, sendMessage, stopChat } from "../../store/index.ts";
import { showToast } from "../../store/uiStore.ts";

const MAX_FILE_BYTES = 64 * 1024 * 1024;

export const ChatComposer = React.memo(function ChatComposer({ onSend }: { onSend: () => void }) {
  const threadId = useStore(chatStore, (s) => s.activeThreadId);
  const draft = useStore(chatStore, (s) => getThreadDraft(s, s.activeThreadId));
  const generating = useStore(chatStore, (s) => isThreadGenerating(getActiveThreadData(s)));
  const awaitingReply = useStore(chatStore, (s) => isThreadAwaitingReply(s));
  const sending = useStore(chatStore, (s) => s.sending);
  const activeThreadTitle = useStore(chatStore, (s) =>
    s.activeThreadId === MAIN_THREAD_ID
      ? "消息"
      : `发送至 ${s.threads.find((t) => t.id === s.activeThreadId)?.title ?? "旁聊"}`,
  );
  const hasDraft = draft.text.trim().length > 0 || draft.files.length > 0;

  const [focused, setFocused] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; start: number; end: number } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const plusWrapRef = useRef<HTMLDivElement | null>(null);

  // Create and revoke object URLs for image thumbnails
  const imagePreviews = useMemo(() => {
    const urls = new Map<File, string>();
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return urls;
    for (const f of draft.files) {
      if (f.type.startsWith("image/")) {
        urls.set(f, URL.createObjectURL(f));
      }
    }
    return urls;
  }, [draft.files]);

  useEffect(() => {
    return () => {
      if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
      imagePreviews.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [imagePreviews]);

  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (e: MouseEvent) => {
      if (plusWrapRef.current && !plusWrapRef.current.contains(e.target as Node)) {
        setPlusOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPlusOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [plusOpen]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(168, Math.max(24, el.scrollHeight))}px`;
  }, [draft.text]);

  const addFiles = (fileList: FileList | File[]) => {
    const arr = Array.from(fileList);
    const valid: File[] = [];
    for (const f of arr) {
      if (f.size > MAX_FILE_BYTES) {
        showToast(`文件 ${f.name} 超过 64 MB 上限`);
      } else {
        valid.push(f);
      }
    }
    if (valid.length) {
      patchDraft(threadId, (prev) => ({ ...prev, files: [...prev.files, ...valid] }));
      textareaRef.current?.focus();
    }
  };

  const submit = () => {
    if (sending || !hasDraft) return;
    onSend();
    void sendMessage();
  };

  const restoreCaret = (pos: number) => {
    const run = () => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      try {
        el.setSelectionRange(pos, pos);
      } catch {
        // ignore
      }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
  };

  const openComposerMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const el = textareaRef.current;
    const len = draft.text.length;
    const start = el ? Math.min(len, el.selectionStart ?? len) : len;
    const end = el ? Math.min(len, el.selectionEnd ?? len) : len;
    setCtxMenu({ x: e.clientX, y: e.clientY, start: Math.min(start, end), end: Math.max(start, end) });
  };

  const menuEntries: ContextMenuEntry[] = ctxMenu
    ? (() => {
        const hasSelection = ctxMenu.end > ctxMenu.start;
        const selectedText = draft.text.slice(ctxMenu.start, ctxMenu.end);
        const list: ContextMenuEntry[] = [
          {
            id: "cut",
            label: "剪切",
            icon: "scissors",
            shortcut: `${MENU_MOD}+X`,
            disabled: !hasSelection,
            onSelect: () => {
              void navigator.clipboard?.writeText(selectedText);
              const { start, end } = ctxMenu;
              patchDraft(threadId, (p) => ({
                ...p,
                text: p.text.slice(0, start) + p.text.slice(end),
              }));
              restoreCaret(start);
            },
          },
          {
            id: "copy",
            label: "复制",
            icon: "copy",
            shortcut: `${MENU_MOD}+C`,
            disabled: !hasSelection,
            onSelect: () => {
              void navigator.clipboard?.writeText(selectedText);
              showToast("已复制");
            },
          },
          {
            id: "paste",
            label: "粘贴",
            icon: "clipboard",
            shortcut: `${MENU_MOD}+V`,
            onSelect: () => {
              const { start, end } = ctxMenu;
              if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
                showToast("请使用快捷键粘贴");
                return;
              }
              void navigator.clipboard
                .readText()
                .then((pasted) => {
                  if (!pasted) return;
                  patchDraft(threadId, (p) => ({
                    ...p,
                    text: p.text.slice(0, start) + pasted + p.text.slice(end),
                  }));
                  restoreCaret(start + pasted.length);
                })
                .catch(() => {
                  showToast("请使用快捷键粘贴");
                });
            },
          },
          { type: "separator" },
          {
            id: "select-all",
            label: "全选",
            icon: "doc",
            shortcut: `${MENU_MOD}+A`,
            disabled: draft.text.length === 0,
            onSelect: () => {
              const el = textareaRef.current;
              if (!el) return;
              el.focus();
              try {
                el.setSelectionRange(0, el.value.length);
              } catch {
                // ignore
              }
            },
          },
        ];
        if (draft.text.length > 0) {
          list.push({
            id: "clear",
            label: "清空输入",
            icon: "trash",
            danger: true,
            onSelect: () => {
              patchDraft(threadId, (p) => ({ ...p, text: "" }));
              restoreCaret(0);
            },
          });
        }
        return list;
      })()
    : [];

  return (
    <div
      data-testid="composer-shell"
      onContextMenu={openComposerMenu}
      className={cn(
        "mx-auto w-full max-w-[768px] rounded-[28px] border border-white/25 transition-all dark:border-white/10",
        focused || hasDraft ? GLASS_CLASS.composerTyping : GLASS_CLASS.composer,
      )}
    >
      {draft.replyTo ? (
        <div
          data-testid="composer-quote-banner"
          className="mx-3 mt-2.5 flex items-center gap-2 rounded-2xl bg-black/5 px-3 py-1.5 text-xs text-muted-foreground dark:bg-white/10"
        >
          <Icon name="quote" size={13} />
          <span className="min-w-0 flex-1 truncate">{messageSummary(draft.replyTo)}</span>
          <button
            type="button"
            data-testid="composer-quote-cancel"
            aria-label="取消引用"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => patchDraft(threadId, (p) => ({ ...p, replyTo: null }))}
            className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-white/15"
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      ) : null}

      {draft.contextRefs.length ? (
        <div className="mx-3 mt-2 flex flex-wrap gap-1.5">
          {draft.contextRefs.map((ref, idx) => (
            <span
              key={`${ref.id}-${idx}`}
              className="inline-flex items-center gap-1 rounded-full bg-black/6 px-2.5 py-0.5 text-xs text-foreground dark:bg-white/12"
            >
              <Icon name={ref.kind === "goal" ? "goal" : ref.kind === "image" ? "photo" : "doc"} size={12} />
              <span className="max-w-[200px] truncate">{ref.label || ref.id}</span>
              <button
                type="button"
                aria-label="移除上下文"
                onClick={() =>
                  patchDraft(threadId, (p) => ({ ...p, contextRefs: p.contextRefs.filter((_, i) => i !== idx) }))
                }
                className="flex size-5 cursor-pointer items-center justify-center rounded-full opacity-70 hover:opacity-100"
              >
                <Icon name="close" size={11} />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {draft.files.length ? (
        <div className="oka-thin-scroll mx-3 mt-2.5 flex gap-2 overflow-x-auto pb-1">
          {draft.files.map((file, idx) => {
            const thumb = imagePreviews.get(file);
            return (
              <div
                key={`${file.name}-${idx}`}
                className="relative flex h-12 shrink-0 items-center gap-2 rounded-xl bg-black/6 px-2 pr-7 text-xs dark:bg-white/10"
              >
                {thumb ? (
                  <img src={thumb} alt={file.name} className="size-8 shrink-0 rounded-lg object-cover" />
                ) : (
                  <Icon name="doc" size={15} className="ml-1 text-muted-foreground" />
                )}
                <div className="max-w-[140px]">
                  <div className="truncate font-medium text-foreground">{file.name}</div>
                  <div className="text-[10px] text-muted-foreground">{formatBytes(file.size)}</div>
                </div>
                <button
                  type="button"
                  aria-label={`移除 ${file.name}`}
                  onClick={() =>
                    patchDraft(threadId, (p) => ({ ...p, files: p.files.filter((_, i) => i !== idx) }))
                  }
                  className="absolute right-1 top-1 flex size-5 cursor-pointer items-center justify-center rounded-full bg-card text-muted-foreground hover:text-foreground"
                >
                  <Icon name="close" size={10} />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="flex min-h-[54px] items-end gap-1.5 px-2.5 py-2">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />

        <div ref={plusWrapRef} className="relative">
          <button
            type="button"
            data-testid="composer-plus-btn"
            aria-label="更多操作"
            aria-expanded={plusOpen}
            title="上传文件（最大 64 MB）、图片或新建旁聊"
            onClick={() => setPlusOpen((v) => !v)}
            className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground transition hover:bg-black/8 active:scale-95 dark:hover:bg-white/12"
          >
            <Icon
              name="plus"
              size={19}
              strokeWidth={1.7}
              className={cn("oka-plus-icon", plusOpen && "oka-plus-icon-open")}
            />
          </button>

          {plusOpen ? (
            <div
              data-testid="composer-plus-menu"
              role="menu"
              className={cn(
                "animate-pop-in absolute bottom-11 left-0 z-40 flex w-[168px] flex-col gap-0.5 rounded-2xl border border-white/25 p-1.5 dark:border-white/12",
                GLASS_CLASS.menu,
              )}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setPlusOpen(false);
                  fileInputRef.current?.click();
                }}
                className="flex h-9 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-xs font-medium text-foreground hover:bg-black/6 dark:hover:bg-white/10"
              >
                <Icon name="clip" size={14} />
                <span>上传文件</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setPlusOpen(false);
                  imageInputRef.current?.click();
                }}
                className="flex h-9 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-xs font-medium text-foreground hover:bg-black/6 dark:hover:bg-white/10"
              >
                <Icon name="photo" size={14} />
                <span>上传图片</span>
              </button>
              <hr className="my-0.5 border-border/70" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setPlusOpen(false);
                  void createThread();
                }}
                className="flex h-9 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-xs font-medium text-foreground hover:bg-black/6 dark:hover:bg-white/10"
              >
                <Icon name="newChat" size={14} />
                <span>新建旁聊</span>
              </button>
            </div>
          ) : null}
        </div>

        <textarea
          ref={textareaRef}
          data-testid="composer"
          rows={1}
          value={draft.text}
          placeholder={activeThreadTitle}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onContextMenu={openComposerMenu}
          onChange={(e) => patchDraft(threadId, (p) => ({ ...p, text: e.target.value }))}
          onPaste={(e) => {
            const pastedFiles = e.clipboardData?.files;
            if (pastedFiles?.length) {
              addFiles(pastedFiles);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          className="oka-composer-textarea oka-thin-scroll my-1.5 max-h-[168px] min-h-[24px] flex-1 resize-none bg-transparent text-[15px] leading-6 text-foreground outline-none placeholder:text-muted-foreground"
        />

        {(generating || awaitingReply) && !hasDraft ? (
          <button
            type="button"
            data-testid="composer-stop"
            aria-label="停止生成"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void stopChat()}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition hover:opacity-90 active:scale-95"
          >
            <span className="size-3 rounded-[2px] bg-current" />
          </button>
        ) : hasDraft ? (
          <button
            type="button"
            data-testid="composer-send"
            aria-label="发送"
            disabled={sending}
            onMouseDown={(e) => e.preventDefault()}
            onClick={submit}
            className="animate-send-in flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition hover:opacity-90 active:scale-95 disabled:opacity-45"
          >
            <Icon name="sendUp" size={16} strokeWidth={2.2} />
          </button>
        ) : null}
      </div>

      {ctxMenu ? (
        <ContextMenu
          testId="composer-context-menu"
          label="输入框快捷菜单"
          x={ctxMenu.x}
          y={ctxMenu.y}
          entries={menuEntries}
          onClose={() => setCtxMenu(null)}
        />
      ) : null}
    </div>
  );
});
