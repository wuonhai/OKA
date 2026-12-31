import { colorScheme, createMotion, LayoutAnimation, platform, reduceMotion, type MotionSpec, type ViewStyle } from "nsh";

// Motion runs on the host. System reduced motion wins over all timings.
export function feedback(): ViewStyle {
  return {
    transitionProperty: "background-color, color, opacity, transform, scale, border-color, box-shadow",
    transitionDuration: reduceMotion() ? 0 : 150,
    transitionTimingFunction: "cubic-bezier(.4,0,.2,1)",
  };
}

export function focusRing(options?: { inset?: boolean }): ViewStyle {
  const dark = colorScheme() === "dark";
  const halo = dark ? "#181819" : "#fcfcfc";
  const ring = dark ? "#0074e8" : "#0564c9";
  const boxShadow = options?.inset
    ? `inset 0 0 0 2px ${ring}, inset 0 0 0 4px ${halo}`
    : `0 0 0 2px ${halo}, 0 0 0 4px ${ring}`;
  return reduceMotion() ? { boxShadow, transitionDuration: 0 } : { boxShadow };
}

export function pressed(): ViewStyle {
  return reduceMotion() ? { opacity: 0.76 } : { scale: 0.96, opacity: 0.84, transitionDuration: 100 };
}

// Keep the scrim and the card in sync. On dismissal the host fades the
// composite, so it needs a longer tail than the scaling entrance.
const searchDuration = platform.os === "web" ? 300 : 295;
const searchExitDuration = 325;

const entrances = {
  railHint: {
    duration: 130,
    easing: [0.18, 0.78, 0.2, 1],
    keyframes: { opacity: [0, 1], translateX: [-4, 0], scale: [0.97, 1] },
  },
  dock: { duration: 180, easing: "easeOut", keyframes: { opacity: [0, 1], translateX: [-12, 0] } },
  panel: { duration: 180, easing: [0.15, 1, 0.4, 1], keyframes: { opacity: [0, 1], translateX: [20, 0] } },
  searchScrim: { duration: searchDuration, easing: [0.24, 0.15, 0.3, 1], keyframes: { opacity: [0, 1] } },
  search: {
    duration: searchDuration,
    easing: [0.24, 0.15, 0.3, 1],
    keyframes: { opacity: [0, 1], scale: [0.98, 1] },
  },
  menu: {
    duration: 170,
    easing: [0.17, 0.6, 0.36, 1],
    keyframes: { opacity: [0, 1], translateX: [-5, 0], scale: [0.96, 1] },
  },
  goalDialog: {
    duration: 135,
    easing: [0.18, 0.74, 0.31, 1],
    keyframes: { opacity: [0, 1], scale: [0.95, 1] },
  },
  goalBackdrop: {
    duration: 118, easing: [0.23, 0.35, 0.3, 1], keyframes: { opacity: [0, 1] },
  },
  dialog: {
    duration: 180,
    easing: [0.32, 0.72, 0, 1],
    keyframes: { opacity: [0, 1], scale: [0.96, 1], translateY: [5, 0] },
  },
  popup: {
    duration: 150,
    easing: [0.15, 1, 0.4, 1],
    keyframes: { opacity: [0, 1], scale: [0.95, 1], translateY: [3, 0] },
  },
  scrim: { duration: 150, easing: "easeOut", keyframes: { opacity: [0, 1] } },
  drawer: { duration: 300, easing: [0.32, 0.72, 0, 1], keyframes: { translateX: [-330, 0] } },
  toast: { duration: 180, easing: [0.15, 1, 0.4, 1], keyframes: { opacity: [0, 1], translateY: [10, 0] } },
  badge: { duration: 180, easing: [0.15, 1, 0.4, 1], keyframes: { opacity: [0, 1], scale: [0.88, 1] } },
} satisfies Record<string, MotionSpec>;

export function enter(kind: keyof typeof entrances) {
  return createMotion({ enter: entrances[kind] }).style;
}

export function resizePanes() {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext({
    duration: 200,
    create: { type: "bezier", bezier: [0.15, 1, 0.4, 1], property: "opacity", duration: 100 },
    update: { type: "bezier", bezier: [0.32, 0.72, 0, 1] },
    delete: { type: "easeOut", property: "opacity", duration: 80 },
  });
}

// The search panel and its backdrop leave together. Settings accelerates out.
export function fadePanel(kind: "settings" | "search") {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext({
    duration: kind === "search" ? searchExitDuration : 145,
    delete: {
      type: "bezier",
      property: "opacity",
      bezier: kind === "search" ? [0.26, 0.12, 0.33, 1] : [0.42, 0, 1, 1],
    },
  });
}

export function fadeRemoved() {
  if (!reduceMotion())
    LayoutAnimation.configureNext({
      duration: 120,
      delete: { type: "easeOut", property: "opacity" },
    });
}
