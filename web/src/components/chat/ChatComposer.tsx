import React, { useEffect, useRef, useState } from "react";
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
import { sendMessage, stopChat } from "../../store/index.ts";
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
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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

  return (
    <div
      data-testid="composer-shell"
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
              <Icon name={ref.kind === "goal" ? "goal" : "doc"} size={12} />
              <span className="max-w-[200px] truncate">{ref.label || ref.id}</span>
              <button
                type="button"
                aria-label="移除上下文"
                onClick={() =>
                  patchDraft(threadId, (p) => ({ ...p, contextRefs: p.contextRefs.filter((_, i) => i !== idx) }))
                }
                className="cursor-pointer opacity-70 hover:opacity-100"
              >
                <Icon name="close" size={11} />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {draft.files.length ? (
        <div className="oka-thin-scroll mx-3 mt-2.5 flex gap-2 overflow-x-auto pb-1">
          {draft.files.map((file, idx) => (
            <div
              key={`${file.name}-${idx}`}
              className="relative flex h-12 shrink-0 items-center gap-2 rounded-xl bg-black/6 px-3 pr-7 text-xs dark:bg-white/10"
            >
              <Icon name="doc" size={15} className="text-muted-foreground" />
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
                className="absolute right-1.5 top-1.5 flex size-4 cursor-pointer items-center justify-center rounded-full bg-card text-muted-foreground hover:text-foreground"
              >
                <Icon name="close" size={10} />
              </button>
            </div>
          ))}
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
        <button
          type="button"
          aria-label="添加附件"
          title="上传文件（最大 64 MB，服务端落盘按需解析）"
          onClick={() => fileInputRef.current?.click()}
          className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground transition hover:bg-black/8 active:scale-95 dark:hover:bg-white/12"
        >
          <Icon name="plus" size={19} strokeWidth={1.7} />
        </button>

        <textarea
          ref={textareaRef}
          data-testid="composer"
          rows={1}
          value={draft.text}
          placeholder={activeThreadTitle}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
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
          className="oka-thin-scroll my-1.5 max-h-[168px] min-h-[24px] flex-1 resize-none bg-transparent text-[15px] leading-6 text-foreground placeholder:text-muted-foreground outline-none"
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
            className="animate-pop-in flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition hover:opacity-90 active:scale-95 disabled:opacity-45"
          >
            <Icon name="sendUp" size={16} strokeWidth={2.2} />
          </button>
        ) : null}
      </div>
    </div>
  );
});
