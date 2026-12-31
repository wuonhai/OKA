import {
  Animated,
  batch,
  Canvas,
  cleanup,
  computed,
  createAnimatedValue,
  createMotion,
  Easing,
  effect,
  keymap,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type AnimatedNode,
  type CanvasRenderingContext2D,
  type CompositeAnimation,
  type ViewRef,
} from "nsh";
import { deriveIslandSnapshot, type IslandPhase, type IslandSnapshot } from "../client/islandState";
import { isFinished } from "../client/goals";
import type { OkaStore } from "../client/okaClient";
import { ActivityGlyph, createActivityAnimation } from "../design/ActivityGlyph";
import { Icon } from "../design/icons";
import { feedback, pressed } from "../design/motion";
import { createOkaDoneAnimation, OkaDoneGlyph, OkaLogoMark } from "../design/OkaDoneGlyph";

export interface DynamicIslandProps {
  store: OkaStore;
  compact?: boolean;
  showMenu?: boolean;
  name: string;
  onProfile: (mode: "avatar" | "name") => void;
  onOpenProfileSheet?: () => void;
  onOpenSettings?: () => void;
  onOpenGoals?: () => void;
  onOpenModels?: () => void;
}

const MOB_TOP = 12;
const MOB_COMPACT_H = 36;
const MOB_DEFAULT_W = 212;
const MOB_RUN_W = 236;
const MOB_EXP_W = 378;
const MOB_EXP_H = 236;

const DESK_TOP = 14;
const DESK_COMPACT_H = 42;
const DESK_DEFAULT_W = 198;
const DESK_WIDE_W = 256;
const DESK_EXP_W = 378;
const DESK_EXP_H = 228;

const EXPAND_SPRING = { type: "spring", stiffness: 420, damping: 32, mass: 1 } as const;
const COLLAPSE_SPRING = { type: "spring", stiffness: 480, damping: 38, mass: 1 } as const;
const PILL_WIDTH_SPRING = { type: "spring", stiffness: 440, damping: 34, mass: 1 } as const;

const CONFETTI_COLORS = ["#388bff", "#6ee7ff", "#ffffff", "#60a5fa"] as const;

function drawRoundedRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const cr = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + cr, y);
  c.lineTo(x + w - cr, y);
  c.quadraticCurveTo(x + w, y, x + w, y + cr);
  c.lineTo(x + w, y + h - cr);
  c.quadraticCurveTo(x + w, y + h, x + w - cr, y + h);
  c.lineTo(x + cr, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - cr);
  c.lineTo(x, y + cr);
  c.quadraticCurveTo(x, y, x + cr, y);
  c.closePath();
}

function IdleWaveform(props: { time: AnimatedNode; size?: number }) {
  const sz = props.size ?? 18;
  const cy = sz / 2;
  const b0h = props.time.interpolate({ inputRange: [0, 500, 1000], outputRange: [5.5, 9.5, 5.5] });
  const b0y = props.time.interpolate({ inputRange: [0, 500, 1000], outputRange: [cy - 2.75, cy - 4.75, cy - 2.75] });
  const b1h = props.time.interpolate({ inputRange: [0, 350, 750, 1000], outputRange: [8.5, 12.5, 7.0, 8.5] });
  const b1y = props.time.interpolate({ inputRange: [0, 350, 750, 1000], outputRange: [cy - 4.25, cy - 6.25, cy - 3.5, cy - 4.25] });
  const b2h = props.time.interpolate({ inputRange: [0, 500, 1000], outputRange: [9.5, 5.5, 9.5] });
  const b2y = props.time.interpolate({ inputRange: [0, 500, 1000], outputRange: [cy - 4.75, cy - 2.75, cy - 4.75] });
  const draw = (c: CanvasRenderingContext2D, box: { width: number; height: number }) => {
    const cx = box.width / 2;
    c.fillStyle = "#7cb8ff";
    c.beginPath(); c.rect(cx - 6.2, b0y, 2.4, b0h); c.fill();
    c.beginPath(); c.rect(cx - 1.2, b1y, 2.4, b1h); c.fill();
    c.beginPath(); c.rect(cx + 3.8, b2y, 2.4, b2h); c.fill();
  };
  return <Canvas draw={draw} style={{ width: sz, height: sz, pointerEvents: "none" }} />;
}

function ProgressSpinner(props: { spin: AnimatedNode; size?: number }) {
  const sz = props.size ?? 16;
  const angle = props.spin.interpolate({ inputRange: [0, 1000], outputRange: [0, Math.PI * 2] });
  const draw = (c: CanvasRenderingContext2D, box: { width: number; height: number }) => {
    const cx = box.width / 2;
    const cy = box.height / 2;
    const r = Math.max(4, sz / 2 - 2.2);
    c.strokeStyle = "rgba(255,255,255,0.18)";
    c.lineWidth = 2;
    c.beginPath();
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.stroke();

    c.save();
    c.translate(cx, cy);
    c.rotate(angle);
    c.strokeStyle = "#60a5fa";
    c.lineWidth = 2;
    c.lineCap = "round";
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 1.15);
    c.stroke();
    c.restore();
  };
  return <Canvas draw={draw} style={{ width: sz, height: sz, pointerEvents: "none" }} />;
}

const CONFETTI_SAMPLES = [0, 125, 250, 375, 500, 625, 750, 875, 1000];
const CONFETTI_META = Array.from({ length: 14 }, (_, i) => {
  const g = -Math.PI / 2 + (i / 13 - 0.5) * 2.5 + Math.sin(i * 7.1) * 0.12;
  const sp = 105 + 45 * Math.sin(i * 3.7);
  const maxLife = 0.65 + 0.28 * Math.abs(Math.sin(i * 1.9));
  const xs: number[] = [];
  const ys: number[] = [];
  const rots: number[] = [];
  const scales: number[] = [];
  const alphas: number[] = [];
  for (const s of CONFETTI_SAMPLES) {
    const t = (s / 1000) * 0.94;
    const drag = (1 - Math.exp(-3.4 * t)) / 3.4;
    const life = Math.max(0, Math.min(1, 1 - t / maxLife));
    xs.push(Math.cos(g) * sp * drag);
    ys.push(-4 + Math.sin(g) * sp * drag + 100 * t * t);
    rots.push(i + t * (6 + 3 * Math.sin(i)));
    scales.push(Math.sqrt(life));
    alphas.push(life > 0.05 ? Math.min(1, life * 1.6) : 0);
  }
  return { color: CONFETTI_COLORS[i % 4], xs, ys, rots, scales, alphas };
});

function ConfettiBurst(props: { progress: AnimatedNode; size: number }) {
  const draw = (c: CanvasRenderingContext2D, box: { width: number; height: number }) => {
    const ox = box.width / 2;
    const oy = box.height / 2;
    for (const p of CONFETTI_META) {
      const dx = props.progress.interpolate({ inputRange: CONFETTI_SAMPLES, outputRange: p.xs });
      const dy = props.progress.interpolate({ inputRange: CONFETTI_SAMPLES, outputRange: p.ys });
      const rot = props.progress.interpolate({ inputRange: CONFETTI_SAMPLES, outputRange: p.rots });
      const sc = props.progress.interpolate({ inputRange: CONFETTI_SAMPLES, outputRange: p.scales });
      const alpha = props.progress.interpolate({ inputRange: CONFETTI_SAMPLES, outputRange: p.alphas });
      c.save();
      c.translate(ox, oy);
      c.translate(dx, dy);
      c.rotate(rot);
      c.scale(sc, sc);
      c.globalAlpha = alpha;
      c.fillStyle = p.color;
      drawRoundedRect(c, -2.1, -3.2, 4.2, 6.4, 1.3);
      c.fill();
      c.restore();
    }
  };
  return (
    <Canvas
      draw={draw}
      style={{ width: props.size, height: props.size, pointerEvents: "none" }}
    />
  );
}

function StepBadge(props: { status: "done" | "active" | "pending" }) {
  if (props.status === "done") {
    return (
      <View class="size-3.5 items-center justify-center rounded-full bg-[#388bff]">
        <Icon name="check" size={9} color="#ffffff" strokeWidth={2.6} />
      </View>
    );
  }
  if (props.status === "active") {
    return <View class="size-3.5 rounded-full border-[1.7px] border-[#60a5fa]" />;
  }
  return <View class="size-3.5 rounded-full border-[1.4px] border-white/30" />;
}

export function DynamicIsland(props: DynamicIslandProps) {
  const { store } = props;
  const hostWidth = signal(windowSize().width);
  const expanded = signal(false);
  const displayPhase = signal<IslandPhase>("idle");
  const latchedSnap = signal<IslandSnapshot | null>(null);
  const handoffActive = signal(false);
  const showConfetti = signal(false);

  let compactRef: ViewRef | undefined;

  const actAnim = createActivityAnimation(() => {
    const s = latchedSnap() ?? liveSnap();
    return s.icon;
  });
  const doneAnim = createOkaDoneAnimation();
  const staticPhase = createAnimatedValue(0);
  const idleWaveTime = createAnimatedValue(0);
  const spinTime = createAnimatedValue(0);
  const confettiTime = createAnimatedValue(0);

  // Built once on mount: UI-thread native pan gesture values (zero per-frame JS relayout).
  const compactDragY = createAnimatedValue(0);
  const compactPullY = compactDragY.interpolate({
    inputRange: [-20, 0, 40, 120],
    outputRange: [-4, 0, 12, 24],
    extrapolate: "clamp",
  });
  const compactPullScaleX = compactDragY.interpolate({
    inputRange: [0, 60, 140],
    outputRange: [1, 0.985, 0.97],
    extrapolate: "clamp",
  });
  const compactPullScaleY = compactDragY.interpolate({
    inputRange: [0, 60, 140],
    outputRange: [1, 1.08, 1.14],
    extrapolate: "clamp",
  });

  const expandedDragY = createAnimatedValue(0);
  const expandedPullY = expandedDragY.interpolate({
    inputRange: [-120, -40, 0, 30],
    outputRange: [-28, -12, 0, 5],
    extrapolate: "clamp",
  });
  const expandedPullScale = expandedDragY.interpolate({
    inputRange: [-120, 0, 30],
    outputRange: [0.96, 1, 1.01],
    extrapolate: "clamp",
  });

  // Built once on mount: UI-thread AnimatedNode arithmetic graph for left -> right logo handoff.
  const handoffProgress = createAnimatedValue(0);
  const handoffSpan = createAnimatedValue(140);
  const handoffTx = handoffProgress.mul(handoffSpan);
  const handoffOpacity = handoffProgress.interpolate({ inputRange: [0, 0.58, 1], outputRange: [1, 0.9, 0] });
  const handoffScale = handoffProgress.interpolate({ inputRange: [0, 0.55, 1], outputRange: [1, 0.85, 0.58] });
  const handoffRot = handoffProgress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "77deg"] });

  const iconMotion = createMotion();
  const labelMotion = createMotion();
  const doneHopMotion = createMotion();
  const panelMotion = createMotion({
    enter: {
      delay: 40,
      duration: 200,
      easing: "easeOut",
      keyframes: { opacity: [0, 1], translateY: [6, 0] },
    },
  });

  let idleWaveLoop: CompositeAnimation | undefined;
  let spinLoop: CompositeAnimation | undefined;
  let handoffGen = 0;
  let confettiTimer: ReturnType<typeof setTimeout> | undefined;
  let confettiHideTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let collapseSettleTimer: ReturnType<typeof setTimeout> | undefined;
  let prevLivePhase: "idle" | "running" = "idle";
  let prevCompactW = 0;
  let isDisposed = false;

  const clearPhaseTimers = () => {
    handoffGen += 1;
    clearTimeout(confettiTimer);
    clearTimeout(confettiHideTimer);
    clearTimeout(settleTimer);
    clearTimeout(collapseSettleTimer);
  };

  const stopLoops = () => {
    idleWaveLoop?.stop();
    idleWaveLoop = undefined;
    spinLoop?.stop();
    spinLoop = undefined;
  };

  cleanup(() => {
    isDisposed = true;
    clearPhaseTimers();
    stopLoops();
    void idleWaveTime.stop();
    void spinTime.stop();
    void handoffProgress.stop();
    void confettiTime.stop();
    void compactDragY.stop();
    void expandedDragY.stop();
  });

  const liveSnap = computed(() => {
    const activeGoalsCount = store.goals().filter((g) => !isFinished(g)).length;
    const vis = store.visibleMessages();
    const isRealGenerating = vis.some((m) => m.status === "streaming" && !m.id.startsWith("profile_reply_"));
    return deriveIslandSnapshot({
      assistantName: props.name,
      generating: isRealGenerating,
      awaitingReply: store.awaitingReply(),
      messages: vis,
      tasks: store.tasks(),
      decisions: store.decisions(),
      activeModelId: store.activeModelSummary()?.modelId ?? null,
      activeGoalsCount,
      inboxCount: store.inbox().length,
    });
  });

  const shownSnap = computed<IslandSnapshot>(() => {
    const phase = displayPhase();
    const live = liveSnap();
    if (phase === "running") return live.phase === "running" ? live : (latchedSnap() ?? live);
    if (phase === "done" || phase === "attention") return latchedSnap() ?? live;
    return live;
  });

  const availWidth = () => Math.max(240, hostWidth() || windowSize().width);

  const computeCompactSize = (phase: IslandPhase, snap: IslandSnapshot) => {
    const wAvail = availWidth();
    if (props.compact) {
      const maxCompactW = Math.max(168, wAvail - (props.showMenu ? 140 : 128));
      const w = phase === "running" ? Math.min(MOB_RUN_W, maxCompactW) : Math.min(MOB_DEFAULT_W, maxCompactW);
      return { w, h: MOB_COMPACT_H, radius: 18, top: MOB_TOP };
    }
    const maxDeskCompactW = Math.max(168, wAvail - (props.showMenu ? 176 : 32));
    const desiredDeskW = phase === "running" && snap.desktopWide ? DESK_WIDE_W : DESK_DEFAULT_W;
    return { w: Math.min(desiredDeskW, maxDeskCompactW), h: DESK_COMPACT_H, radius: 21, top: DESK_TOP };
  };

  const compactGeom = computed(() => computeCompactSize(displayPhase(), shownSnap()));

  const expandedGeom = computed(() => {
    const wAvail = availWidth();
    if (props.compact) {
      return {
        w: Math.min(MOB_EXP_W, Math.max(240, wAvail - 24)),
        h: MOB_EXP_H,
        radius: 32,
        top: MOB_TOP,
      };
    }
    return {
      w: Math.min(DESK_EXP_W, Math.max(280, wAvail - 24)),
      h: DESK_EXP_H,
      radius: 28,
      top: DESK_TOP,
    };
  });

  const animateCompactWidthIfChanged = (nextPhase: IslandPhase, nextSnap: IslandSnapshot) => {
    const nextW = computeCompactSize(nextPhase, nextSnap).w;
    if (prevCompactW > 0 && nextW !== prevCompactW && !untracked(expanded) && !reduceMotion()) {
      compactRef?.animateLayout(PILL_WIDTH_SPRING);
    }
    prevCompactW = nextW;
  };

  // Drive live phase transitions: idle -> running (handoff + staggered reveal) -> done (1320ms glyph + confetti) -> idle.
  effect(() => {
    const live = liveSnap();
    const curLive: "idle" | "running" = live.phase === "running" ? "running" : "idle";
    if (curLive === "running") {
      if (prevLivePhase === "idle") {
        clearPhaseTimers();
        const isReduced = reduceMotion();
        const startW = computeCompactSize(untracked(displayPhase), live).w;
        animateCompactWidthIfChanged("running", live);
        batch(() => {
          latchedSnap.set(live);
          showConfetti.set(false);
          displayPhase.set("running");
        });
        if (!isReduced) {
          const gen = ++handoffGen;
          handoffSpan.set(Math.max(80, startW - 58));
          handoffProgress.set(0);
          handoffActive.set(true);
          void handoffProgress.timing(1, { duration: 220, easing: Easing.out(Easing.cubic) }).then(() => {
            if (!isDisposed && handoffGen === gen) handoffActive.set(false);
          });
          // Stagger icon & label entrance behind the flying logo to prevent ghost overlap.
          void iconMotion.play({
            delay: 110,
            duration: 130,
            easing: "easeOut",
            keyframes: { opacity: [0, 1], scale: [0.72, 1], translateY: [3, 0] },
          });
          void labelMotion.play({
            delay: 130,
            duration: 120,
            easing: "easeOut",
            keyframes: { opacity: [0, 1], translateY: [4, 0] },
          });
        } else {
          handoffActive.set(false);
        }
      } else {
        animateCompactWidthIfChanged("running", live);
        batch(() => {
          latchedSnap.set(live);
          displayPhase.set("running");
        });
      }
    } else if (prevLivePhase === "running") {
      clearPhaseTimers();
      handoffActive.set(false);
      const prev = untracked(latchedSnap) ?? live;
      const outcome = live.terminalOutcome ?? "complete";
      if (outcome === "error" || outcome === "stopped") {
        const attnSnap: IslandSnapshot = {
          ...prev,
          phase: "attention",
          icon: outcome === "error" ? "alert" : "pause",
          mobileStatus: outcome === "error" ? "已中断" : "已停止",
          desktopStatus: outcome === "error" ? "连接中断，请重试" : "已停止生成",
          doneShort: outcome === "error" ? "连接已中断" : "已停止生成",
          doneTitle: outcome === "error" ? "本次响应已中断" : "已停止当前生成",
          doneSub: outcome === "error" ? "请检查模型配置或网络后重试" : "点击下方输入可继续对话",
          outputLine: outcome === "error" ? "upstream error or timeout" : "cancelled by user",
          terminalOutcome: outcome,
        };
        animateCompactWidthIfChanged("attention", attnSnap);
        batch(() => {
          latchedSnap.set(attnSnap);
          displayPhase.set("attention");
          showConfetti.set(false);
        });
        settleTimer = setTimeout(() => {
          if (!untracked(expanded) && untracked(displayPhase) === "attention") {
            const idleSnap = untracked(liveSnap);
            animateCompactWidthIfChanged("idle", idleSnap);
            batch(() => {
              displayPhase.set("idle");
              latchedSnap.set(null);
            });
          }
        }, 2400);
      } else {
        const doneSnap: IslandSnapshot = { ...prev, phase: "done", progress: 1, terminalOutcome: "complete" };
        animateCompactWidthIfChanged("done", doneSnap);
        batch(() => {
          latchedSnap.set(doneSnap);
          displayPhase.set("done");
        });
        doneAnim.play();
        if (!reduceMotion()) {
          confettiTimer = setTimeout(() => {
            showConfetti.set(true);
            confettiTime.set(0);
            void confettiTime.timing(1000, { duration: 920, easing: "linear" });
            void doneHopMotion.play({
              duration: 280,
              easing: "easeOut",
              keyframes: { translateY: [0, -3, 0], scale: [1, 1.08, 1] },
            });
            confettiHideTimer = setTimeout(() => showConfetti.set(false), 960);
          }, 1160);
        }
        settleTimer = setTimeout(() => {
          if (!untracked(expanded) && untracked(displayPhase) === "done") {
            const idleSnap = untracked(liveSnap);
            animateCompactWidthIfChanged("idle", idleSnap);
            batch(() => {
              displayPhase.set("idle");
              latchedSnap.set(null);
            });
          }
        }, 3200);
      }
    } else {
      prevCompactW = computeCompactSize(untracked(displayPhase), live).w;
    }
    prevLivePhase = curLive;
  });

  // Sync ambient/activity loops cleanly with phase and reduceMotion().
  effect(() => {
    const phase = displayPhase();
    const isReduced = reduceMotion();
    shownSnap().icon;
    stopLoops();
    if (isReduced) {
      actAnim.stop();
      idleWaveTime.set(250);
      spinTime.set(0);
      return;
    }
    if (phase === "running") {
      actAnim.start();
      spinTime.set(0);
      spinLoop = Animated.loop(
        Animated.timing(spinTime, { toValue: 1000, duration: 1100, easing: "linear" }),
        { resetBeforeIteration: true },
      );
      void spinLoop.start();
    } else if (phase === "idle") {
      actAnim.stop();
      if (props.compact) {
        idleWaveTime.set(0);
        idleWaveLoop = Animated.loop(
          Animated.timing(idleWaveTime, { toValue: 1000, duration: 1800, easing: "linear" }),
          { resetBeforeIteration: true },
        );
        void idleWaveLoop.start();
      }
    } else {
      actAnim.stop();
    }
  });

  const collapse = () => {
    if (!expanded()) return;
    void expandedDragY.stop();
    expandedDragY.set(0);
    compactDragY.set(0);
    expanded.set(false);
    const p = displayPhase();
    if (p === "done" || p === "attention") {
      clearTimeout(collapseSettleTimer);
      collapseSettleTimer = setTimeout(() => {
        if (!untracked(expanded) && (untracked(displayPhase) === "done" || untracked(displayPhase) === "attention")) {
          const idleSnap = untracked(liveSnap);
          animateCompactWidthIfChanged("idle", idleSnap);
          batch(() => {
            displayPhase.set("idle");
            latchedSnap.set(null);
          });
        }
      }, 400);
    }
  };

  const expand = () => {
    clearTimeout(collapseSettleTimer);
    void compactDragY.stop();
    compactDragY.set(0);
    expandedDragY.set(0);
    expanded.set(true);
  };

  const toggle = () => {
    if (expanded()) collapse();
    else expand();
  };

  effect(() => {
    if (!expanded()) return;
    return keymap.bind("escape", collapse, { when: "always", overFocused: true });
  });

  const runQuickAction = (fn?: () => void) => {
    collapse();
    fn?.();
  };

  const canShowModels = () => Boolean(props.onOpenModels) && !store.isModelConfigLocked();
  const isDoneOrAttn = () => displayPhase() === "done" || displayPhase() === "attention";
  const glowBorder = () =>
    displayPhase() === "running"
      ? "rgba(96, 165, 250, 0.42)"
      : displayPhase() === "done"
        ? "rgba(110, 200, 255, 0.45)"
        : displayPhase() === "attention"
          ? "rgba(248, 113, 113, 0.36)"
          : "rgba(191, 224, 255, 0.16)";
  const glowShadow = () =>
    displayPhase() === "running"
      ? "0 8px 28px rgba(56, 139, 255, 0.24)"
      : displayPhase() === "done"
        ? "0 10px 30px rgba(88, 168, 255, 0.28)"
        : displayPhase() === "attention"
          ? "0 8px 24px rgba(248, 113, 113, 0.2)"
          : "0 6px 20px rgba(0, 0, 0, 0.24)";

  const doneGlyphPx = (compact: boolean) => (compact ? 35 : 38);
  const doneSlotPx = (compact: boolean) => (compact ? 24 : 26);

  // Offset of the right completion icon center relative to the compact capsule center.
  const confettiOffsetX = computed(() => {
    const geom = compactGeom();
    const padX = props.compact ? 11 : 13;
    const slot = doneSlotPx(!!props.compact);
    return geom.w / 2 - padX - slot / 2;
  });

  const sharedIconTransition = () => (reduceMotion() ? null : expanded() ? EXPAND_SPRING : COLLAPSE_SPRING);

  return (
    <View
      sharedScope={props.compact ? "island-mobile" : "island-desktop"}
      class="absolute inset-x-0 top-0 bottom-0"
      style={{ pointerEvents: "box-none" }}
      onLayout={(e) => {
        if (e.bounds.size.width > 0) hostWidth.set(e.bounds.size.width);
      }}
    >
      {expanded() ? (
        <View
          role="button"
          accessibilityLabel="收起灵动岛"
          onPress={collapse}
          class="absolute inset-x-0 top-0 z-20"
          style={{ height: windowSize().height, backgroundColor: "transparent" }}
        />
      ) : null}

      <View
        class="items-center"
        style={{
          marginTop: props.compact ? MOB_TOP : DESK_TOP,
          pointerEvents: "box-none",
          zIndex: expanded() ? 30 : 10,
        }}
      >
        {!expanded() ? (
          <View
            style={{
              pointerEvents: "box-none",
              translate: [0, compactPullY],
              scale: [compactPullScaleX, compactPullScaleY],
            }}
          >
            <View
              ref={(r) => {
                compactRef = r;
              }}
              testID="dynamic-island"
              role="button"
              accessibilityLabel="灵动岛状态胶囊"
              accessibilityState={{ expanded: false }}
              sharedBounds="oka-dynamic-island"
              sharedResize="clip"
              sharedTransition={reduceMotion() ? null : COLLAPSE_SPRING}
              pan={{ y: compactDragY }}
              panActivation={{ direction: "down", activeOffsetY: 8, failOffsetX: 16 }}
              onPanEnd={(e) => {
                if (!e.cancelled && (e.translation.y > 28 || e.velocity.y > 320)) {
                  compactDragY.set(0);
                  expand();
                } else {
                  void compactDragY.spring(0, { stiffness: 460, damping: 28, velocity: e.velocity.y });
                }
              }}
              onPress={toggle}
              class="overflow-hidden border"
              style={{
                width: compactGeom().w,
                height: compactGeom().h,
                borderRadius: compactGeom().radius,
                borderColor: glowBorder(),
                boxShadow: glowShadow(),
                backgroundColor: "#090b10",
                transitionProperty: "border-color, box-shadow",
                transitionDuration: reduceMotion() ? 0 : 220,
                transitionTimingFunction: "spring(420, 32)",
              }}
            >
              {/* Subtle top specular highlight */}
              <View
                class="absolute inset-x-0 top-0 h-[1px]"
                style={{ backgroundColor: "rgba(210, 232, 255, 0.22)", pointerEvents: "none" }}
              />

              {/* UI-thread AnimatedNode graph for left -> right logo handoff */}
              {handoffActive() ? (
                <View
                  class="absolute left-[14px] top-0 bottom-0 justify-center"
                  style={{
                    pointerEvents: "none",
                    opacity: handoffOpacity,
                    transform: [
                      { translateX: handoffTx },
                      { scale: handoffScale },
                      { rotate: handoffRot },
                    ],
                  }}
                >
                  <OkaLogoMark size={props.compact ? 20 : 22} tone="dark" />
                </View>
              ) : null}

              <View
                class="flex-1 flex-row items-center justify-between"
                style={{ paddingHorizontal: props.compact ? 11 : 13 }}
              >
                {/* Shared left icon slot */}
                <View
                  sharedElement="oka-island-icon"
                  sharedTransition={sharedIconTransition()}
                  class="flex-row items-center justify-center"
                  style={{ width: props.compact ? 24 : 26 }}
                >
                  {displayPhase() === "idle" ? (
                    <OkaLogoMark size={props.compact ? 20 : 22} tone="dark" />
                  ) : (
                    <View style={iconMotion.style}>
                      <ActivityGlyph
                        icon={shownSnap().icon}
                        size={props.compact ? 22 : 24}
                        phase={displayPhase() === "running" ? actAnim.phase : staticPhase}
                        color="#f8fafc"
                        accent={displayPhase() === "attention" ? "#f87171" : "#60a5fa"}
                      />
                    </View>
                  )}
                </View>

                {/* Center slot */}
                {props.compact ? (
                  <View class="flex-1" />
                ) : (
                  <View class="flex-1 items-center justify-center px-2" style={labelMotion.style}>
                    {displayPhase() === "idle" ? (
                      <Text class="text-[13px] font-medium text-white/90" style={{ numberOfLines: 1 }}>
                        有什么想一起做的？
                      </Text>
                    ) : isDoneOrAttn() ? (
                      <Text
                        class={
                          displayPhase() === "attention"
                            ? "text-[13px] font-medium text-red-200"
                            : "text-[13px] font-medium text-[#e2f0ff]"
                        }
                        style={{ numberOfLines: 1 }}
                      >
                        {shownSnap().doneShort}
                      </Text>
                    ) : (
                      <Text class="text-[13px] font-medium text-white" style={{ numberOfLines: 1 }}>
                        {shownSnap().desktopStatus}
                      </Text>
                    )}
                  </View>
                )}

                {/* Right slot (desktop idle clean with zero extra blue dot; mobile running has no blue dot) */}
                {props.compact ? (
                  displayPhase() === "idle" ? (
                    <View class="items-center justify-center" style={{ width: 24 }}>
                      <IdleWaveform time={idleWaveTime} size={18} />
                    </View>
                  ) : displayPhase() === "running" ? (
                    <View class="items-center justify-center" style={{ paddingRight: 3 }}>
                      <View style={labelMotion.style}>
                        <Text class="text-[12px] font-medium text-[#f8fafc]" style={{ numberOfLines: 1 }}>
                          {shownSnap().mobileStatus}
                        </Text>
                      </View>
                    </View>
                  ) : displayPhase() === "done" ? (
                    <View
                      class="items-center justify-center"
                      style={{ width: doneSlotPx(true), height: doneSlotPx(true), ...doneHopMotion.style }}
                    >
                      <View class="absolute items-center justify-center" style={{ width: 35, height: 35 }}>
                        <OkaDoneGlyph size={doneGlyphPx(true)} time={doneAnim.time} tone="dark" />
                      </View>
                    </View>
                  ) : (
                    <View class="items-center justify-center" style={{ paddingRight: 3 }}>
                      <Text class="text-[12px] font-medium text-red-200" style={{ numberOfLines: 1 }}>
                        {shownSnap().mobileStatus}
                      </Text>
                    </View>
                  )
                ) : displayPhase() === "idle" ? (
                  <View style={{ width: 26 }} />
                ) : displayPhase() === "running" ? (
                  <View class="items-center justify-center" style={{ width: 26 }}>
                    <ProgressSpinner spin={spinTime} size={16} />
                  </View>
                ) : displayPhase() === "done" ? (
                  <View
                    class="items-center justify-center"
                    style={{ width: doneSlotPx(false), height: doneSlotPx(false), ...doneHopMotion.style }}
                  >
                    <View class="absolute items-center justify-center" style={{ width: 38, height: 38 }}>
                      <OkaDoneGlyph size={doneGlyphPx(false)} time={doneAnim.time} tone="dark" />
                    </View>
                  </View>
                ) : (
                  <View class="items-center justify-center" style={{ width: 26 }}>
                    <Icon name="close" size={14} color="#fca5a5" />
                  </View>
                )}
              </View>
            </View>

            {/* Unclipped confetti burst anchored outside the overflow-hidden capsule */}
            {showConfetti() ? (
              <View
                class="absolute top-0 bottom-0 items-center justify-center"
                style={{
                  left: 0,
                  right: 0,
                  pointerEvents: "none",
                }}
              >
                <View style={{ translate: [confettiOffsetX(), 0] }}>
                  <ConfettiBurst progress={confettiTime} size={props.compact ? 116 : 128} />
                </View>
              </View>
            ) : null}
          </View>
        ) : (
          <View
            style={{
              pointerEvents: "box-none",
              translate: [0, expandedPullY],
              scale: expandedPullScale,
            }}
          >
            <View
              testID="dynamic-island"
              accessibilityLabel="灵动岛状态胶囊"
              accessibilityState={{ expanded: true }}
              sharedBounds="oka-dynamic-island"
              sharedResize="clip"
              sharedTransition={reduceMotion() ? null : EXPAND_SPRING}
              class="overflow-hidden border"
              style={{
                width: expandedGeom().w,
                height: expandedGeom().h,
                borderRadius: expandedGeom().radius,
                borderColor: glowBorder(),
                boxShadow: glowShadow(),
                backgroundColor: "#090b10",
                transitionProperty: "border-color, box-shadow",
                transitionDuration: reduceMotion() ? 0 : 220,
                transitionTimingFunction: "spring(420, 32)",
              }}
            >
              {/* Subtle top specular highlight */}
              <View
                class="absolute inset-x-0 top-0 h-[1px]"
                style={{ backgroundColor: "rgba(210, 232, 255, 0.22)", pointerEvents: "none" }}
              />

              <View class="flex-1 p-4" style={{ paddingTop: props.compact ? 14 : 16 }}>
                {/* Expanded Header: UI-thread swipe-up collapse + tap collapse */}
                <View
                  role="button"
                  accessibilityLabel="收起详情"
                  pan={{ y: expandedDragY }}
                  panActivation={{ direction: "up", activeOffsetY: 8, failOffsetX: 16 }}
                  onPanEnd={(e) => {
                    if (!e.cancelled && (e.translation.y < -22 || e.velocity.y < -300)) {
                      expandedDragY.set(0);
                      collapse();
                    } else {
                      void expandedDragY.spring(0, { stiffness: 460, damping: 28, velocity: e.velocity.y });
                    }
                  }}
                  onPress={collapse}
                  class="flex-row items-center gap-3 pb-3"
                >
                  <View
                    sharedElement="oka-island-icon"
                    sharedTransition={sharedIconTransition()}
                    class="size-9 items-center justify-center rounded-full bg-white/8"
                  >
                    {displayPhase() === "idle" ? (
                      <OkaLogoMark size={22} tone="dark" />
                    ) : (
                      <ActivityGlyph
                        icon={shownSnap().icon}
                        size={24}
                        phase={displayPhase() === "running" ? actAnim.phase : staticPhase}
                        color="#f8fafc"
                        accent={displayPhase() === "attention" ? "#f87171" : "#60a5fa"}
                      />
                    )}
                  </View>
                  <View class="min-w-0 flex-1">
                    <Text class="text-[15px] font-semibold leading-5 text-white" style={{ numberOfLines: 1 }}>
                      {displayPhase() === "idle"
                        ? props.name
                        : isDoneOrAttn()
                          ? shownSnap().doneTitle
                          : shownSnap().runningTitle}
                    </Text>
                    <Text class="text-[12px] leading-4 text-slate-300/75" style={{ numberOfLines: 1 }}>
                      {isDoneOrAttn() ? shownSnap().doneSub : shownSnap().runningSub}
                    </Text>
                  </View>
                  {displayPhase() === "idle" ? (
                    <View class="rounded-full bg-[#388bff]/18 px-2.5 py-1">
                      <Text class="text-[11px] font-medium text-[#93c5fd]">待命中</Text>
                    </View>
                  ) : displayPhase() === "running" ? (
                    <View class="flex-row items-center gap-2">
                      {shownSnap().stepChip ? (
                        <Text class="text-[11px] font-medium text-slate-200/85">{shownSnap().stepChip}</Text>
                      ) : null}
                      <ProgressSpinner spin={spinTime} size={16} />
                    </View>
                  ) : displayPhase() === "done" ? (
                    <View class="items-center justify-center" style={{ width: 32, height: 32 }}>
                      <View class="absolute items-center justify-center" style={{ width: 42, height: 42 }}>
                        <OkaDoneGlyph size={40} time={doneAnim.time} tone="dark" />
                      </View>
                    </View>
                  ) : (
                    <View class="rounded-full bg-red-500/20 px-2.5 py-1">
                      <Text class="text-[11px] font-medium text-red-200">{shownSnap().mobileStatus}</Text>
                    </View>
                  )}
                </View>

                {/* Inner Detail Panel with staggered entrance */}
                <View
                  class="flex-1 justify-between rounded-[20px] border p-3.5"
                  style={{
                    backgroundColor: "#151a27",
                    borderColor: "rgba(130, 175, 255, 0.16)",
                    ...panelMotion.style,
                  }}
                >
                  {displayPhase() === "idle" ? (
                    <View class="flex-1 justify-between gap-2">
                      <View class="gap-1.5">
                        <Text class="text-[12px] text-[#94c5ff]/95">
                          输入指令后，胶囊将按当前环节实时切换：
                        </Text>
                        <View class="flex-row items-center gap-2">
                          <View class="rounded-md bg-[#388bff]/20 px-1.5 py-0.5">
                            <Text class="text-[11px] font-semibold text-[#7dd3fc]">构建</Text>
                          </View>
                          <Text class="flex-1 text-[12px] text-slate-200/85" style={{ numberOfLines: 1 }}>
                            执行命令与测试 · 展示实时进度
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-2">
                          <View class="rounded-md bg-[#388bff]/20 px-1.5 py-0.5">
                            <Text class="text-[11px] font-semibold text-[#7dd3fc]">检索</Text>
                          </View>
                          <Text class="flex-1 text-[12px] text-slate-200/85" style={{ numberOfLines: 1 }}>
                            检索知识库与笔记 · 命中片段重排
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-2">
                          <View class="rounded-md bg-[#388bff]/20 px-1.5 py-0.5">
                            <Text class="text-[11px] font-semibold text-[#7dd3fc]">完成</Text>
                          </View>
                          <Text class="flex-1 text-[12px] text-slate-200/85" style={{ numberOfLines: 1 }}>
                            任务结束时触发 oka 完成动画
                          </Text>
                        </View>
                      </View>

                      {/* Soft quick actions (keeps profile editing, goals & settings reachable) */}
                      <View class="flex-row flex-wrap items-center gap-1.5 pt-1">
                        {props.compact ? (
                          <>
                            {props.onOpenProfileSheet ? (
                              <View
                                role="button"
                                accessibilityLabel="助手资料"
                                onPress={() => runQuickAction(props.onOpenProfileSheet)}
                                style={feedback()}
                                activeStyle={pressed()}
                                class="rounded-full bg-white/10 px-2.5 py-1 hover:bg-white/18"
                              >
                                <Text class="text-[11px] font-medium text-white">助手资料</Text>
                              </View>
                            ) : null}
                            {props.onOpenGoals ? (
                              <View
                                role="button"
                                accessibilityLabel="打开目标"
                                onPress={() => runQuickAction(props.onOpenGoals)}
                                style={feedback()}
                                activeStyle={pressed()}
                                class="rounded-full bg-white/10 px-2.5 py-1 hover:bg-white/18"
                              >
                                <Text class="text-[11px] font-medium text-white">目标</Text>
                              </View>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <View
                              role="button"
                              accessibilityLabel="修改名称"
                              onPress={() => runQuickAction(() => props.onProfile("name"))}
                              style={feedback()}
                              activeStyle={pressed()}
                              class="rounded-full bg-white/10 px-2.5 py-1 hover:bg-white/18"
                            >
                              <Text class="text-[11px] font-medium text-white">修改名称</Text>
                            </View>
                            <View
                              role="button"
                              accessibilityLabel="更换头像"
                              onPress={() => runQuickAction(() => props.onProfile("avatar"))}
                              style={feedback()}
                              activeStyle={pressed()}
                              class="rounded-full bg-white/10 px-2.5 py-1 hover:bg-white/18"
                            >
                              <Text class="text-[11px] font-medium text-white">更换头像</Text>
                            </View>
                            {canShowModels() ? (
                              <View
                                role="button"
                                accessibilityLabel="打开模型中心"
                                onPress={() => runQuickAction(props.onOpenModels)}
                                style={feedback()}
                                activeStyle={pressed()}
                                class="rounded-full bg-[#388bff]/25 px-2.5 py-1 hover:bg-[#388bff]/35"
                              >
                                <Text class="text-[11px] font-medium text-[#bfdbfe]">模型中心</Text>
                              </View>
                            ) : null}
                          </>
                        )}
                        {props.onOpenSettings ? (
                          <View
                            role="button"
                            accessibilityLabel="打开设置"
                            onPress={() => runQuickAction(props.onOpenSettings)}
                            style={feedback()}
                            activeStyle={pressed()}
                            class="rounded-full bg-white/10 px-2.5 py-1 hover:bg-white/18"
                          >
                            <Text class="text-[11px] font-medium text-white">设置</Text>
                          </View>
                        ) : null}
                      </View>
                    </View>
                  ) : (
                    <View class="flex-1 justify-between gap-2">
                      <View class="gap-1.5">
                        {shownSnap().cmdLine ? (
                          <Text class="text-[12px] text-[#94c5ff]/95" style={{ numberOfLines: 1 }}>
                            {shownSnap().cmdLine}
                          </Text>
                        ) : null}
                        <Each of={shownSnap().steps} key="index">
                          {(st) => {
                            const status = () =>
                              isDoneOrAttn() && displayPhase() === "done" ? "done" : st().status;
                            return (
                              <View class="flex-row items-center gap-2">
                                <StepBadge status={status()} />
                                <Text
                                  class={
                                    status() === "done"
                                      ? "flex-1 text-[12px] text-slate-100"
                                      : status() === "active"
                                        ? "flex-1 text-[12px] font-semibold text-white"
                                        : "flex-1 text-[12px] text-white/50"
                                  }
                                  style={{ numberOfLines: 1 }}
                                >
                                  {st().label}
                                </Text>
                                <Text
                                  class={
                                    status() === "done"
                                      ? "text-[11px] text-[#6ec8ff]/90"
                                      : "text-[11px] text-white/40"
                                  }
                                >
                                  {status() === "done"
                                    ? st().meta && st().meta !== "进行中" && st().meta !== "等待"
                                      ? st().meta
                                      : "完成"
                                    : status() === "active"
                                      ? "进行中"
                                      : "等待"}
                                </Text>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                      <View class="gap-1.5">
                        <Text
                          class={displayPhase() === "done" ? "text-[12px] text-[#7dd3fc]" : "text-[12px] text-white/60"}
                          style={{ numberOfLines: 1 }}
                        >
                          {isDoneOrAttn()
                            ? shownSnap().outputLine || shownSnap().doneSub
                            : "再次点击或上滑即可收起回岛"}
                        </Text>
                        <View class="h-[3px] overflow-hidden rounded-full bg-white/10">
                          <View
                            class={
                              displayPhase() === "attention"
                                ? "h-[3px] rounded-full bg-red-400"
                                : "h-[3px] rounded-full bg-[#388bff]"
                            }
                            style={{
                              width: `${Math.round(Math.max(0.05, Math.min(1, shownSnap().progress)) * 100)}%`,
                            }}
                          />
                        </View>
                      </View>
                    </View>
                  )}
                </View>
              </View>
            </View>
          </View>
        )}
      </View>
    </View>
  );
}
