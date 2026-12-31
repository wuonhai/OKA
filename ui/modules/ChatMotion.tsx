import { createMotion, reduceMotion, View, type MotionSpec } from "nsh";

const easeOut: [number, number, number, number] = [0.2, 0, 0, 1];

export const bubbleIn: MotionSpec = {
  duration: 200, easing: easeOut,
  keyframes: { translateY: [8, 0], opacity: [0, 1], scale: [0.98, 1] },
};

export const sendIn: MotionSpec = {
  duration: 260, easing: [0.18, 0.78, 0.22, 1],
  keyframes: { translateY: [32, 0], opacity: [0.12, 1], scale: [0.94, 1] },
};

// On a phone the input clears first, then the bubble grows at the right
// edge. Its centre rises just a few points during the last four frames.
export const compactSendIn: MotionSpec = {
  duration: 234, easing: "linear",
  keyframes: [
    { offset: 0,    translateY: 8, opacity: 0,    scale: 0.12 },
    { offset: 0.22, translateY: 8, opacity: 0,    scale: 0.12 },
    { offset: 0.32, translateY: 7, opacity: 0.88, scale: 0.43 },
    { offset: 0.46, translateY: 5, opacity: 1,    scale: 0.73 },
    { offset: 0.60, translateY: 2, opacity: 1,    scale: 0.90 },
    { offset: 0.75, translateY: 1, opacity: 1,    scale: 0.97 },
    { offset: 1,    translateY: 0, opacity: 1,    scale: 1 },
  ],
};

export const popIn: MotionSpec = {
  duration: 190, easing: easeOut,
  keyframes: { scale: [0.85, 1.025, 1], opacity: [0, 1, 1] },
};

export const sendButtonIn: MotionSpec = {
  duration: 245,
  easing: [0.24, 0.22, 0.36, 1],
  keyframes: { scaleX: [0.25, 1], scaleY: [0.82, 1], opacity: [0, 1] },
};

export function MessageHighlight() {
  const highlight = createMotion({
    enter: {
      duration: 2000,
      easing: "easeOut",
      keyframes: [
        { offset: 0, opacity: 0 },
        { offset: 0.1, opacity: 0.12 },
        { offset: 0.6, opacity: 0.12 },
        { offset: 1, opacity: 0 },
      ],
    },
  });
  return (
    <View class="absolute inset-0 bg-primary"
      style={{ pointerEvents: "none", opacity: reduceMotion() ? 0.12 : highlight.opacity }} />
  );
}

function TypingDot(props: { delay: number }) {
  const dot = createMotion({
    enter: {
      duration: 1100, iterations: "infinite", delay: props.delay,
      easing: "easeInOut",
      keyframes: [
        { offset: 0, translateY: 0, opacity: 0.4 },
        { offset: 0.2, translateY: -3, opacity: 0.95 },
        { offset: 0.4, translateY: 0, opacity: 0.4 },
        { offset: 1, translateY: 0, opacity: 0.4 },
      ],
    },
  });
  return <View class="size-[6px] rounded-full bg-[#626467] dark:bg-[#b6b8ba]" style={dot.style} />;
}

export function TypingDots() {
  return (
    <View testID="reply-in-progress" accessibilityLabel="正在回复"
      class="h-[44px] w-[62px] flex-row items-center justify-center gap-1 rounded-[22px] bg-[#e9eaeb] dark:bg-[#252628]">
      {[0, 120, 240].map((delay) => <TypingDot delay={delay} />)}
    </View>
  );
}
