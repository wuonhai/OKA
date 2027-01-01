import React, { useEffect, useRef } from "react";
import { isReducedMotion } from "../lib/utils.ts";

export const OKA_DONE_DURATION = 1320;

function interp(value: number, inputRange: number[], outputRange: number[]): number {
  if (value <= inputRange[0]) return outputRange[0];
  const last = inputRange.length - 1;
  if (value >= inputRange[last]) return outputRange[last];
  for (let i = 0; i < last; i++) {
    const a = inputRange[i];
    const b = inputRange[i + 1];
    if (value >= a && value <= b) {
      const t = b === a ? 0 : (value - a) / (b - a);
      return outputRange[i] + (outputRange[i + 1] - outputRange[i]) * t;
    }
  }
  return outputRange[last];
}

export function OkaLogoMark({ size = 24, tone = "light" }: { size?: number; tone?: "light" | "dark" }) {
  const dark = tone === "dark";
  const gradId = `oka-logo-grad-${tone}-${size}`;
  return (
    <svg width={size} height={size} viewBox="0 0 22.6 22.6" aria-hidden="true" className="shrink-0">
      <defs>
        <linearGradient id={gradId} x1="15.3" y1="0.3" x2="15.3" y2="22.3" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={dark ? "#58a8ff" : "#388bff"} />
          <stop offset="100%" stopColor={dark ? "#1c64e8" : "#1142b0"} />
        </linearGradient>
      </defs>
      <path
        d="M 19.725 14.168 A 8.9 8.9 0 1 1 19.725 8.432"
        fill="none"
        stroke={`url(#${gradId})`}
        strokeWidth="4.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const ROT_RANGE = [0, 120, 240, 350, 420, 560, 680, 820, 920, 980, 1320];
const ROT_OUT = [0, 1.504, 4.472, 7.596, 8.713, 9.934, 11.104, 12.168, 12.631, 12.566371, 12.566371];
const END_OUT = [5.955063, 5.128122, 2.946122, 0.363122, 0.433122, 2.248122, 3.906122, 5.494122, 5.957122, 5.955063, 5.955063];
const BREATH_IN = [0, 180, 380, 600, 860, 960, 1080, 1160, 1320];
const BREATH_OUT = [1, 0.96, 0.935, 0.975, 0.99, 1.048, 0.992, 1, 1];
const TIP_IN = [0, 880, 1015, 1090, 1165, 1215, 1245, 1290, 1320];
const TIP_X = [14.5, 14.5, 16.9, 18.8, 20.7, 21.85, 21.95, 21.7, 21.7];
const TIP_Y = [18.3, 18.3, 20.7, 18.8, 16.9, 15.75, 15.65, 15.9, 15.9];

export function OkaDoneGlyph({
  size = 24,
  tone = "dark",
  playing = true,
  runId = 0,
  testId,
}: {
  size?: number;
  tone?: "light" | "dark";
  playing?: boolean;
  runId?: number;
  testId?: string;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);

    const drawFrame = (t: number) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);
      const unit = size / 36;
      ctx.scale(unit, unit);

      const dark = tone === "dark";
      const rot = interp(t, ROT_RANGE, ROT_OUT);
      const endAngle = interp(t, ROT_RANGE, END_OUT);
      const breath = interp(t, BREATH_IN, BREATH_OUT);

      ctx.save();
      ctx.translate(18, 18);
      ctx.scale(breath, breath);
      ctx.rotate(rot);
      const ringGrad = ctx.createLinearGradient(4, -11, 4, 11);
      ringGrad.addColorStop(0, dark ? "#58a8ff" : "#388bff");
      ringGrad.addColorStop(1, dark ? "#1c64e8" : "#1142b0");
      ctx.strokeStyle = ringGrad;
      ctx.lineWidth = 4.8;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.arc(0, 0, 8.9, 0.328122, endAngle);
      ctx.stroke();
      ctx.restore();

      const alpha = interp(t, [0, 865, 895, 1320], [0, 0, 1, 1]);
      if (alpha > 0) {
        ctx.save();
        ctx.globalAlpha = alpha;
        const checkGrad = ctx.createLinearGradient(18, 14, 18, 22);
        checkGrad.addColorStop(0, dark ? "#8ecaff" : "#388bff");
        checkGrad.addColorStop(1, dark ? "#4396ff" : "#1142b0");
        ctx.strokeStyle = checkGrad;
        ctx.lineWidth = dark ? 3.0 : 2.9;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        const elbowX = interp(t, [0, 880, 1015, 1320], [14.5, 14.5, 16.9, 16.9]);
        const elbowY = interp(t, [0, 880, 1015, 1320], [18.3, 18.3, 20.7, 20.7]);
        const tipX = interp(t, TIP_IN, TIP_X);
        const tipY = interp(t, TIP_IN, TIP_Y);
        ctx.beginPath();
        ctx.moveTo(14.5, 18.3);
        ctx.lineTo(elbowX, elbowY);
        ctx.lineTo(tipX, tipY);
        ctx.stroke();
        ctx.restore();
      }
    };

    if (!playing || isReducedMotion()) {
      drawFrame(OKA_DONE_DURATION);
      return;
    }

    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const elapsed = Math.min(OKA_DONE_DURATION, now - start);
      drawFrame(elapsed);
      if (elapsed < OKA_DONE_DURATION) {
        raf = requestAnimationFrame(tick);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [size, tone, playing, runId]);

  return (
    <canvas
      ref={ref}
      data-testid={testId}
      style={{ width: size, height: size, pointerEvents: "none" }}
      aria-label="已完成"
    />
  );
}
