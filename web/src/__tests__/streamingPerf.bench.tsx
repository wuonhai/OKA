import { act, render } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";

const itemUpdateCounts = new Map<string, number>();

vi.mock("../components/chat/MessageItem.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/chat/MessageItem.tsx")>();
  const ActualItem = actual.MessageItem;
  const SpyMessageItem = React.memo(function SpyMessageItem(props: React.ComponentProps<typeof ActualItem>) {
    return (
      <React.Profiler
        id={`msg:${props.msg.id}`}
        onRender={(_id, phase) => {
          if (phase === "update") {
            const prev = itemUpdateCounts.get(props.msg.id) ?? 0;
            itemUpdateCounts.set(props.msg.id, prev + 1);
          }
        }}
      >
        <ActualItem {...props} />
      </React.Profiler>
    );
  });
  return { ...actual, MessageItem: SpyMessageItem };
});

import { ChatView } from "../components/chat/ChatView.tsx";
import { ThreadsPanel } from "../components/threads/ThreadsPanel.tsx";
import { chatStore, MAIN_THREAD_ID } from "../store/chatStore.ts";
import { flushStreamDeltas, handleServerEvent } from "../store/index.ts";
import type { ChatMessage } from "../types/index.ts";

describe("Streaming performance benchmark (<React.Profiler>)", () => {
  afterEach(() => {
    itemUpdateCounts.clear();
  });

  test("100 rich Markdown messages x 500 stream_delta: 0 completed MessageItem & ThreadsPanel re-renders, <500ms", async () => {
    const richMessages: ChatMessage[] = Array.from({ length: 100 }, (_, i) => ({
      id: `m_done_${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      status: "complete",
      createdAt: 1_700_000_000_000 + i * 1000,
      blocks: [
        {
          type: "text",
          markdown:
            i % 2 === 0
              ? `用户第 ${i} 条提问：**性能**与 *隔离* 校验`
              : `## 标题 ${i}\n\n- 要点 A\n- 要点 B\n\n\`\`\`ts\nconst v${i} = ${i};\n\`\`\`\n\n| 列1 | 列2 |\n| --- | --- |\n| a | ${i} |`,
        },
      ],
    }));
    richMessages.push({
      id: "m_stream",
      role: "assistant",
      status: "streaming",
      createdAt: 1_700_000_200_000,
      blocks: [{ type: "text", markdown: "开始：" }],
    });

    chatStore.setState({
      activeThreadId: MAIN_THREAD_ID,
      threads: [{ id: "thr_side", title: "旁聊 1", updatedAt: 1_700_000_000_000 }],
      byThread: {
        [MAIN_THREAD_ID]: { messages: richMessages, tasks: [], decisions: [], inbox: [] },
      },
      awaitingReplyByThread: {},
      awaitingReply: false,
      jumpMessageId: null,
      sending: false,
    });

    let threadsUpdates = 0;
    let chatViewUpdates = 0;
    let chatCommitMs = 0;

    render(
      <div>
        <React.Profiler
          id="threads-panel"
          onRender={(_id, phase) => {
            if (phase === "update") threadsUpdates += 1;
          }}
        >
          <ThreadsPanel />
        </React.Profiler>
        <React.Profiler
          id="chat-view"
          onRender={(_id, phase, actualDuration) => {
            if (phase === "update") {
              chatViewUpdates += 1;
              chatCommitMs += actualDuration;
            }
          }}
        >
          <ChatView compact={false} />
        </React.Profiler>
      </div>,
    );

    itemUpdateCounts.clear();
    threadsUpdates = 0;
    chatViewUpdates = 0;
    chatCommitMs = 0;

    const wallStart = performance.now();
    await act(async () => {
      for (let i = 1; i <= 500; i++) {
        void handleServerEvent({
          type: "stream_delta",
          payload: { thread_id: MAIN_THREAD_ID, message_id: "m_stream", delta: `块${i} ` },
        });
        if (i % 25 === 0) {
          flushStreamDeltas();
        }
      }
      flushStreamDeltas();
    });
    const wallMs = performance.now() - wallStart;

    let completedRerenders = 0;
    for (let i = 0; i < 100; i++) {
      completedRerenders += itemUpdateCounts.get(`m_done_${i}`) ?? 0;
    }
    const streamingRerenders = itemUpdateCounts.get("m_stream") ?? 0;

    console.log(
      `[streamingPerf.bench] deltas=500 batches=20 chatViewUpdates=${chatViewUpdates} completedMessageItemUpdates=${completedRerenders} streamingMessageItemUpdates=${streamingRerenders} threadsPanelUpdates=${threadsUpdates} reactCommitMs=${chatCommitMs.toFixed(2)} wallMs=${wallMs.toFixed(2)}`,
    );

    expect(completedRerenders).toBe(0);
    expect(threadsUpdates).toBe(0);
    expect(streamingRerenders).toBeGreaterThan(0);
    expect(chatCommitMs).toBeLessThan(500);
  });
});
