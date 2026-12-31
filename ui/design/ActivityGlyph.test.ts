import type { CanvasRenderingContext2D } from "nsh";
import { describe, expect, test } from "nsh/test";
import {
  ACTIVITY_ICONS,
  ACTIVITY_META,
  moodActivity,
  moodLabel,
  renderActivityGlyph,
  type ActivityGroup,
  type ActivityIconName,
} from "./ActivityGlyph";

function sampleBetween(phase: number) {
  return (inputRange: number[], outputRange: number[]) => {
    expect(inputRange.length).toBe(outputRange.length);
    for (let i = 1; i < inputRange.length; i++) {
      expect(inputRange[i]).toBeGreaterThan(inputRange[i - 1]);
    }
    expect(inputRange[0]).toBe(0);
    expect(inputRange[inputRange.length - 1]).toBe(1000);
    if (phase <= inputRange[0]) return outputRange[0];
    const last = inputRange.length - 1;
    if (phase >= inputRange[last]) return outputRange[last];
    for (let i = 0; i < last; i++) {
      if (phase <= inputRange[i + 1]) {
        const u = (phase - inputRange[i]) / (inputRange[i + 1] - inputRange[i]);
        return outputRange[i] + (outputRange[i + 1] - outputRange[i]) * u;
      }
    }
    return outputRange[last];
  };
}

function createMockCanvas() {
  let depth = 0;
  let drawCalls = 0;
  const checkNums = (nums: unknown[]) => {
    for (const v of nums) {
      expect(typeof v).toBe("number");
      expect(Number.isFinite(v as number)).toBe(true);
    }
  };
  const ctx = {
    strokeStyle: "#000000",
    fillStyle: "#000000",
    lineWidth: 1,
    lineCap: "round",
    lineJoin: "round",
    globalAlpha: 1,
    save() {
      depth += 1;
    },
    restore() {
      depth -= 1;
      expect(depth).toBeGreaterThanOrEqual(0);
    },
    translate(x: number, y: number) {
      checkNums([x, y]);
    },
    scale(x: number, y: number) {
      checkNums([x, y]);
      expect(x).toBeGreaterThan(0);
      expect(y).toBeGreaterThan(0);
    },
    rotate(a: number) {
      checkNums([a]);
    },
    beginPath() {},
    closePath() {},
    rect(x: number, y: number, w: number, h: number) {
      checkNums([x, y, w, h]);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
    },
    moveTo(x: number, y: number) {
      checkNums([x, y]);
    },
    lineTo(x: number, y: number) {
      checkNums([x, y]);
    },
    quadraticCurveTo(cpx: number, cpy: number, x: number, y: number) {
      checkNums([cpx, cpy, x, y]);
    },
    bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number) {
      checkNums([cp1x, cp1y, cp2x, cp2y, x, y]);
    },
    arc(x: number, y: number, r: number, start: number, end: number) {
      checkNums([x, y, r, start, end]);
      expect(r).toBeGreaterThan(0);
    },
    ellipse(x: number, y: number, rx: number, ry: number, rot: number, start: number, end: number) {
      checkNums([x, y, rx, ry, rot, start, end]);
      expect(rx).toBeGreaterThan(0);
      expect(ry).toBeGreaterThan(0);
    },
    stroke() {
      drawCalls += 1;
    },
    fill() {
      drawCalls += 1;
    },
  };
  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    stats: () => ({ depth, drawCalls }),
  };
}

describe("ActivityGlyph 39 枚动效图标全集", () => {
  test("包含 39 个图标、移除 overflow、标注 6 枚重点重做与 15 枚新增场景", () => {
    expect(ACTIVITY_ICONS.length).toBe(39);
    expect((ACTIVITY_ICONS as readonly string[]).includes("overflow")).toBe(false);
    const seen = new Set<ActivityIconName>();
    const groupCounts: Record<ActivityGroup, number> = { chat: 0, code: 0, web: 0, memory: 0, control: 0 };
    let redesigned = 0;
    let added = 0;
    for (const name of ACTIVITY_ICONS) {
      expect(seen.has(name)).toBe(false);
      seen.add(name);
      const meta = ACTIVITY_META[name];
      expect(meta.label.length).toBeGreaterThan(0);
      expect(meta.motion.length).toBeGreaterThan(0);
      expect(meta.duration).toBeGreaterThanOrEqual(1500);
      groupCounts[meta.group] += 1;
      if (meta.redesigned) redesigned += 1;
      if (meta.isNew) added += 1;
    }
    expect(groupCounts).toEqual({ chat: 8, code: 8, web: 8, memory: 8, control: 7 });
    expect(redesigned).toBe(6);
    expect(added).toBe(15);
  });

  test("moodActivity 与 moodLabel 完整映射原有及新增场景（incomplete 回落到 alert）", () => {
    const pairs: [string, ActivityIconName][] = [
      ["idle", "switch"],
      ["typing", "streaming"],
      ["thinking", "thinking"],
      ["idea", "bulb"],
      ["reading", "book"],
      ["writing", "streaming"],
      ["waiting", "hourglass"],
      ["done", "check"],
      ["searching", "search"],
      ["editing", "edit_doc"],
      ["recalling", "memory"],
      ["noting", "note"],
      ["preparing", "toolbox"],
      ["working", "terminal"],
      ["asking", "choices"],
      ["checking", "shield"],
      ["retrying", "retry"],
      ["paused", "pause"],
      ["error", "alert"],
      ["incomplete", "alert"],
      ["steering", "steer"],
      ["scheduling", "calendar"],
      ["voice", "voice"],
      ["coding", "code_diff"],
      ["debugging", "bug_fix"],
      ["committing", "git_branch"],
      ["deploying", "deploy"],
      ["browsing", "web_browse"],
      ["downloading", "download"],
      ["uploading", "upload"],
      ["scanning", "folder_scan"],
      ["imaging", "image_gen"],
      ["translating", "translate"],
      ["connecting", "link_mcp"],
      ["swarm", "swarm"],
      ["compacting", "compress"],
      ["qr_takeover", "qr_scan"],
    ];
    for (const [mood, expected] of pairs) {
      expect(moodActivity(mood)).toBe(expected);
      expect(moodLabel(mood).length).toBeGreaterThan(0);
    }
    expect(moodLabel("incomplete")).toBe("输出已截断");
    expect(moodActivity("unknown-mood")).toBe("switch");
    expect(moodLabel("unknown-mood")).toBe("空闲");
  });

  test("全部 39 个图标在 0/250/500/750/1000 相位下矩阵栈平衡且绘制合法", () => {
    for (const name of ACTIVITY_ICONS) {
      for (const phase of [0, 250, 500, 750, 1000]) {
        const mock = createMockCanvas();
        renderActivityGlyph(mock.ctx, name, sampleBetween(phase));
        const { depth, drawCalls } = mock.stats();
        expect(depth).toBe(0);
        expect(drawCalls).toBeGreaterThanOrEqual(2);
      }
    }
  });
});
