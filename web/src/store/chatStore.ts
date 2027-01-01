import type {
  ChatMessage,
  ChatThread,
  ContextRef,
  DecisionCard,
  InboxItem,
  TaskSummary,
} from "../types/index.ts";
import { createSimpleStore } from "./createStore.ts";

export const MAIN_THREAD_ID = "main";

export interface ThreadDraft {
  text: string;
  files: File[];
  replyTo: ChatMessage | null;
  contextRefs: ContextRef[];
}

export interface ThreadData {
  messages: ChatMessage[];
  tasks: TaskSummary[];
  decisions: DecisionCard[];
  inbox: InboxItem[];
}

export interface ChatState {
  activeThreadId: string;
  threads: ChatThread[];
  byThread: Record<string, ThreadData>;
  drafts: Record<string, ThreadDraft>;
  awaitingReplyByThread: Record<string, boolean>;
  awaitingReply: boolean;
  jumpMessageId: string | null;
  sending: boolean;
}

export const EMPTY_THREAD_DATA: ThreadData = {
  messages: [],
  tasks: [],
  decisions: [],
  inbox: [],
};

export const EMPTY_DRAFT: ThreadDraft = {
  text: "",
  files: [],
  replyTo: null,
  contextRefs: [],
};

export const chatStore = createSimpleStore<ChatState>({
  activeThreadId: MAIN_THREAD_ID,
  threads: [],
  byThread: { [MAIN_THREAD_ID]: EMPTY_THREAD_DATA },
  drafts: {},
  awaitingReplyByThread: {},
  awaitingReply: false,
  jumpMessageId: null,
  sending: false,
});

export function getActiveThreadData(s: ChatState = chatStore.getState()): ThreadData {
  return s.byThread[s.activeThreadId] ?? EMPTY_THREAD_DATA;
}

export function getThreadDraft(s: ChatState, threadId = s.activeThreadId): ThreadDraft {
  return s.drafts[threadId] ?? EMPTY_DRAFT;
}

export function isThreadAwaitingReply(
  s: ChatState = chatStore.getState(),
  threadId = s.activeThreadId,
): boolean {
  return Boolean(s.awaitingReplyByThread[threadId]);
}

export function setThreadAwaitingReply(threadId: string, value: boolean): void {
  chatStore.setState((prev) => {
    const nextMap = { ...prev.awaitingReplyByThread };
    if (value) nextMap[threadId] = true;
    else delete nextMap[threadId];
    return {
      awaitingReplyByThread: nextMap,
      awaitingReply: Boolean(nextMap[prev.activeThreadId]),
    };
  });
}

export function patchThreadData(
  threadId: string,
  updater: (data: ThreadData) => ThreadData,
): void {
  chatStore.setState((prev) => {
    const cur = prev.byThread[threadId] ?? EMPTY_THREAD_DATA;
    const next = updater(cur);
    if (next === cur) return prev;
    return {
      byThread: {
        ...prev.byThread,
        [threadId]: next,
      },
    };
  });
}

export function patchDraft(
  threadId: string,
  updater: (draft: ThreadDraft) => ThreadDraft,
): void {
  chatStore.setState((prev) => {
    const cur = prev.drafts[threadId] ?? EMPTY_DRAFT;
    const next = updater(cur);
    if (next === cur) return prev;
    return {
      drafts: {
        ...prev.drafts,
        [threadId]: next,
      },
    };
  });
}

export function isThreadGenerating(data: ThreadData): boolean {
  return (
    data.messages.some((m) => m.role === "assistant" && m.status === "streaming") ||
    data.tasks.some((t) => t.state === "running" || t.state === "queued")
  );
}

export function resetChatState(): void {
  chatStore.setState({
    activeThreadId: MAIN_THREAD_ID,
    threads: [],
    byThread: { [MAIN_THREAD_ID]: EMPTY_THREAD_DATA },
    drafts: {},
    awaitingReplyByThread: {},
    awaitingReply: false,
    jumpMessageId: null,
    sending: false,
  });
}
