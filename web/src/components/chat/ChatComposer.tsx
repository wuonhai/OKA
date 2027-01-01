import React, { useEffect, useMemo, useRef, useState } from "react";
import { ContextMenu, type ContextMenuEntry, MENU_MOD } from "../../design/ContextMenu.tsx";
import { registerEscapeLayer } from "../../design/controls.tsx";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon } from "../../design/icons.tsx";
import { cn, formatBytes, messageSummary } from "../../lib/utils.ts";
import { authStore, getAccountRole, isModelConfigLocked } from "../../store/authStore.ts";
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
import { createThread, sendMessage, stopChat, updateSandbox } from "../../store/index.ts";
import { getActiveModelRef, settingsStore } from "../../store/settingsStore.ts";
import { openSettings, showToast, uiStore } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

const MAX_FILE_BYTES = 64 * 1024 * 1024;

const APPROVAL_OPTIONS: Array<{ value: "ask_unsafe" | "strict" | "auto_allow"; label: string; desc: string }> = [
  { value: "ask_unsafe", label: "智能授权", desc: "默认，拦截高危写入与命令" },
  { value: "strict", label: "每次确认", desc: "所有写操作与副作用均需确认" },
  { value: "auto_allow", label: "自动执行", desc: "自动放行，仅拦截显式禁止规则" },
];

function approvalLabel(mode: string): string {
  if (mode === "strict") return "每次确认";
  if (mode === "auto_allow" || mode === "allow") return "自动执行";
  return "智能授权";
}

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
  const sandbox = useStore(settingsStore, (s) => s.sandbox);
  const modelShortName = useStore(settingsStore, (s) => {
    const active = getActiveModelRef(s);
    if (!active) return "未配置模型";
    const parts = active.modelId.split("/");
    return parts[parts.length - 1] || active.modelId;
  });
  const modelLocked = useStore(authStore, (s) => isModelConfigLocked(s));
  const canEditPolicy = useStore(authStore, (s) => {
    const role = getAccountRole(s);
    return s.bootstrap.authMode !== "account_hosted" || s.authMode === "byok" || role === "owner" || role === "admin";
  });
  const viewportWidth = useStore(uiStore, (s) => s.viewportWidth);
  const workbenchOpen = useStore(uiStore, (s) => s.workbenchOpen);
  const composerFocusSeq = useStore(uiStore, (s) => s.composerFocusSeq);
  const liveHasActivity = useStore(workspaceStore, (s) =>
    Boolean(
      s.liveStatus &&
        ((s.liveStatus.runningTasks?.length ?? 0) > 0 || (s.liveStatus.pendingDecisions?.length ?? 0) > 0),
    ),
  );
  const threadHasActivity = useStore(chatStore, (s) => {
    const d = getActiveThreadData(s);
    return (
      d.tasks.some((t) => t.state === "running" || t.state === "queued" || t.state === "waiting_decision") ||
      d.decisions.some((x) => x.status === "pending")
    );
  });
  const hasWorkbenchBadge = liveHasActivity || threadHasActivity;
  const hasDraft = draft.text.trim().length > 0 || draft.files.length > 0;

  const [focused, setFocused] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; start: number; end: number } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const plusWrapRef = useRef<HTMLDivElement | null>(null);
  const approvalWrapRef = useRef<HTMLDivElement | null>(null);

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
    const releaseEscape = registerEscapeLayer();
    const onDown = (e: MouseEvent) => {
      if (plusWrapRef.current && !plusWrapRef.current.contains(e.target as Node)) {
        setPlusOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setPlusOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      releaseEscape();
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [plusOpen]);

  useEffect(() => {
    if (!approvalOpen) return;
    const releaseEscape = registerEscapeLayer();
    const onDown = (e: MouseEvent) => {
      if (approvalWrapRef.current && !approvalWrapRef.current.contains(e.target as Node)) {
        setApprovalOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setApprovalOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      releaseEscape();
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [approvalOpen]);

  useEffect(() => {
    if (composerFocusSeq > 0) {
      textareaRef.current?.focus();
    }
  }, [composerFocusSeq]);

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

      <div className="flex flex-col gap-1 px-2.5 pb-2 pt-2.5">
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
          className="oka-composer-textarea oka-thin-scroll max-h-[168px] min-h-[28px] w-full resize-none bg-transparent px-2 py-0.5 text-[15px] leading-6 text-foreground outline-none placeholder:text-muted-foreground"
        />

        <div className="flex min-w-0 items-center justify-between gap-2 pt-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <div ref={plusWrapRef} className="relative shrink-0">
              <button
                type="button"
                data-testid="composer-plus-btn"
                aria-label="更多操作"
                aria-expanded={plusOpen}
                title="上传文件（最大 64 MB）、图片或新建旁聊"
                onClick={() => {
                  setApprovalOpen(false);
                  setPlusOpen((v) => !v);
                }}
                className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground transition hover:bg-black/8 active:scale-95 dark:hover:bg-white/12"
              >
                <Icon
                  name="plus"
                  size={18}
                  strokeWidth={1.75}
                  className={cn("oka-plus-icon", plusOpen && "oka-plus-icon-open")}
                />
              </button>

              {plusOpen ? (
                <div
                  data-testid="composer-plus-menu"
                  role="menu"
                  className={cn(
                    "animate-pop-in absolute bottom-10 left-0 z-40 flex w-[168px] flex-col gap-0.5 rounded-2xl border border-white/25 p-1.5 dark:border-white/12",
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

            <div ref={approvalWrapRef} className="relative shrink-0">
              <button
                type="button"
                data-testid="composer-approval-pill"
                disabled={!canEditPolicy}
                aria-expanded={canEditPolicy ? approvalOpen : undefined}
                aria-haspopup={canEditPolicy ? "menu" : undefined}
                title={canEditPolicy ? "切换执行审批模式" : "审批模式由工作区管理员统一管控"}
                onClick={() => {
                  if (!canEditPolicy) return;
                  setPlusOpen(false);
                  setApprovalOpen((v) => !v);
                }}
                className={cn(
                  "inline-flex min-h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition",
                  canEditPolicy
                    ? "cursor-pointer bg-background/80 text-foreground/90 ring-1 ring-border/60 hover:bg-muted active:scale-95 dark:bg-white/12 dark:hover:bg-white/18"
                    : "cursor-default bg-background/60 text-muted-foreground ring-1 ring-border/40 dark:bg-white/8",
                )}
              >
                <Icon name="shield" size={12} className="shrink-0 opacity-75" />
                <span>{approvalLabel(sandbox.approvalMode)}</span>
                {canEditPolicy ? <Icon name="chevronDown" size={11} className="opacity-60" /> : null}
              </button>

              {approvalOpen && canEditPolicy ? (
                <div
                  data-testid="composer-approval-menu"
                  role="menu"
                  aria-label="选择审批模式"
                  className={cn(
                    "animate-pop-in absolute bottom-9 left-0 z-40 flex w-[224px] flex-col gap-0.5 rounded-2xl border border-white/25 p-1.5 dark:border-white/12",
                    GLASS_CLASS.menu,
                  )}
                >
                  {APPROVAL_OPTIONS.map((opt) => {
                    const active = sandbox.approvalMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="menuitem"
                        data-testid={`approval-option-${opt.value}`}
                        onClick={() => {
                          setApprovalOpen(false);
                          void updateSandbox({ ...sandbox, approvalMode: opt.value });
                        }}
                        className={cn(
                          "flex cursor-pointer flex-col items-start rounded-xl px-3 py-2 text-left transition hover:bg-black/6 dark:hover:bg-white/10",
                          active && "bg-black/6 dark:bg-white/10",
                        )}
                      >
                        <span className="flex w-full items-center justify-between text-xs font-medium text-foreground">
                          <span>{opt.label}</span>
                          {active ? <Icon name="check" size={13} className="text-primary" /> : null}
                        </span>
                        <span className="mt-0.5 text-[10px] text-muted-foreground">{opt.desc}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex min-w-0 shrink-0 items-center gap-1.5">
            {modelLocked ? (
              <span
                data-testid="composer-model-pill"
                title="当前账号由工作区统一分配模型"
                className="inline-flex min-h-7 max-w-[140px] items-center gap-1 truncate rounded-full bg-background/60 px-2.5 text-[11px] font-medium text-muted-foreground ring-1 ring-border/40 dark:bg-white/8"
              >
                <Icon name="lock" size={11} className="shrink-0 opacity-70" />
                <span className="truncate">{modelShortName}</span>
              </span>
            ) : (
              <button
                type="button"
                data-testid="composer-model-pill"
                title="打开模型与路由设置"
                onClick={() => openSettings("models")}
                className="inline-flex min-h-7 max-w-[150px] cursor-pointer items-center gap-1 truncate rounded-full bg-background/80 px-2.5 text-[11px] font-medium text-foreground/90 ring-1 ring-border/60 transition hover:bg-muted active:scale-95 dark:bg-white/12 dark:hover:bg-white/18"
              >
                <Icon name="cpu" size={11} className="shrink-0 opacity-75" />
                <span className="truncate">{modelShortName}</span>
              </button>
            )}

            {viewportWidth >= 1024 ? (
              <button
                type="button"
                data-testid="workbench-toggle-btn"
                aria-label={workbenchOpen ? "收起工作台" : "打开工作台"}
                aria-pressed={workbenchOpen}
                title={workbenchOpen ? "收起工作台" : "打开工作台"}
                onClick={() => uiStore.setState((p) => ({ workbenchOpen: !p.workbenchOpen }))}
                className={cn(
                  "relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition active:scale-95",
                  workbenchOpen
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:bg-black/8 hover:text-foreground dark:hover:bg-white/12",
                )}
              >
                <Icon name="sidebar" size={15} />
                {hasWorkbenchBadge && !workbenchOpen ? (
                  <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-blue-500" />
                ) : null}
              </button>
            ) : null}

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
        </div>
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
