import { describe, expect, test } from "vitest";
import { ACTIVITY_ICONS, renderActivityGlyph } from "../design/ActivityGlyph.tsx";
import { deriveIslandSnapshot, formatCompactToolLabel, stripToolNoise } from "../lib/islandState.ts";

describe("Dynamic Island state & 39 kinetic icons", () => {
  test("strips raw call IDs from tool labels and produces concise display labels", () => {
    expect(stripToolNoise("web_search (call_01_QStTrZhAqX0Z)")).toBe("web_search");
    expect(formatCompactToolLabel("web_search (call_99)")).toBe("web search");
    expect(formatCompactToolLabel("bash (tc_abc123)")).toBe("执行 bash");
    expect(formatCompactToolLabel("read_file (toolu_01)")).toBe("读取文件");
    expect(formatCompactToolLabel("my_custom_tool (call_7)")).toBe("执行 my custom…");
  });

  test("idle snapshot displays full desktop welcome text", () => {
    const snap = deriveIslandSnapshot({
      assistantName: "oka",
      generating: false,
      awaitingReply: false,
      messages: [],
      tasks: [],
      decisions: [],
    });
    expect(snap.phase).toBe("idle");
    expect(snap.desktopStatus).toBe("有什么想一起做的？");
  });

  test("extracts live tool & thinking trace with 3-level disclosure data", () => {
    const snap = deriveIslandSnapshot({
      assistantName: "oka",
      generating: true,
      awaitingReply: false,
      messages: [
        {
          id: "m1",
          role: "assistant",
          status: "streaming",
          createdAt: 1,
          thinking: "第一步先分析用户需求\n第二步调用联网搜索验证数据",
          blocks: [
            {
              type: "tool_capsule",
              tool_name: "web_search (call_01)",
              label: "web_search (call_01)",
              state: "running",
              detail: '{"query":"2026 Go performance"}',
            },
          ],
        },
      ],
      tasks: [],
      decisions: [],
    });
    expect(snap.phase).toBe("running");
    expect(snap.desktopStatus).toBe("web search");
    expect(snap.trace).not.toBeNull();
    expect(snap.trace?.fullThinking).toContain("第一步先分析用户需求");
    expect(snap.trace?.compactSummary).toContain("web search");
  });

  test("handles camelCase toolName when tool_name is missing without throwing", () => {
    const snap = deriveIslandSnapshot({
      assistantName: "oka",
      generating: true,
      awaitingReply: false,
      messages: [
        {
          id: "m_camel",
          role: "assistant",
          status: "streaming",
          createdAt: 1,
          blocks: [
            {
              type: "tool_capsule",
              tool_name: undefined as unknown as string,
              toolName: "web_search",
              label: "Searching",
              state: "running",
            },
          ],
        },
      ],
      tasks: [],
      decisions: [],
    });
    expect(snap.phase).toBe("running");
    expect(snap.desktopStatus).toBe("web search");
    expect(snap.trace?.items[0]?.summary).toBe("Searching");
  });

  test("all 39 ActivityGlyph icons render cleanly across phases", () => {
    expect(ACTIVITY_ICONS).toHaveLength(39);
    const dummyCtx = document.createElement("canvas").getContext("2d")!;
    for (const icon of ACTIVITY_ICONS) {
      for (const p of [0, 250, 500, 750, 1000]) {
        expect(() => {
          renderActivityGlyph(dummyCtx, icon, (ir, or) => {
            if (p <= ir[0]) return or[0];
            return or[or.length - 1];
          });
        }).not.toThrow();
      }
    }
  });
});
