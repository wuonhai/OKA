import React, { useEffect, useRef } from "react";
import { isReducedMotion } from "../lib/utils.ts";
import type { IconName } from "./icons.tsx";

export type RailGlyphIcon = Extract<IconName, "search" | "chat" | "library" | "goal" | "menu" | "doc">;

function interp(t: number, inputRange: number[], outputRange: number[]): number {
  if (t <= inputRange[0]) return outputRange[0];
  const last = inputRange.length - 1;
  if (t >= inputRange[last]) return outputRange[last];
  for (let i = 0; i < last; i++) {
    const a = inputRange[i];
    const b = inputRange[i + 1];
    if (t >= a && t <= b) {
      const k = b === a ? 0 : (t - a) / (b - a);
      return outputRange[i] + (outputRange[i + 1] - outputRange[i]) * k;
    }
  }
  return outputRange[last];
}

function drawGlyph(
  c: CanvasRenderingContext2D,
  icon: IconName,
  size: number,
  t: number,
  color: string,
  cutout?: string,
  strokeWidth = 1.65,
) {
  c.save();
  const unit = size / 26;
  c.scale(unit, unit);
  c.translate(1, 1);
  c.strokeStyle = color;
  c.fillStyle = color;
  c.lineWidth = strokeWidth;
  c.lineJoin = "round";
  c.lineCap = "round";

  const between = (inputRange: number[], outputRange: number[]) => interp(t, inputRange, outputRange);
  const shape = () => {
    if (cutout) c.fill();
    c.stroke();
  };
  const line = (x: number, y: number, to: number, bottom: number) => {
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(to, bottom);
    c.stroke();
  };
  const box = (x: number, y: number, w: number, h: number, r: number) => {
    c.beginPath();
    c.moveTo(x + r, y);
    c.lineTo(x + w - r, y);
    c.quadraticCurveTo(x + w, y, x + w, y + r);
    c.lineTo(x + w, y + h - r);
    c.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    c.lineTo(x + r, y + h);
    c.quadraticCurveTo(x, y + h, x, y + h - r);
    c.lineTo(x, y + r);
    c.quadraticCurveTo(x, y, x + r, y);
    c.closePath();
    shape();
  };

  if (icon === "search") {
    c.translate(10.5, 10.5);
    c.beginPath();
    const depth = between(
      [0, 42, 88, 133, 185, 245, 317, 385, 455, 550, 655, 730],
      [8.2, 7, 0.55, 6, 8.2, 4.5, 0.5, 3.6, 5.8, 7.45, 8.05, 8.2],
    );
    c.ellipse(0, 0, 8.2, depth, Math.PI / 4, 0, 2 * Math.PI);
    c.stroke();
    line(5.8, 5.8, 11.5, 11.5);
  } else if (icon === "chat") {
    c.translate(0, between([0, 95, 185, 285, 455, 655, 830], [0, -2.2, -1.4, 0.9, 0, -0.45, 0]));
    c.beginPath();
    c.moveTo(4.5, 16);
    c.bezierCurveTo(-1.1, 9.4, 4.8, 2.8, 12, 2.8);
    c.bezierCurveTo(18.1, 2.8, 22.2, 6.4, 22.2, 11.8);
    c.bezierCurveTo(22.2, 17.7, 16.6, 22.1, 8.3, 19.6);
    c.lineTo(2.8, 21.1);
    c.lineTo(4.5, 16);
    shape();
    if (cutout) c.fillStyle = cutout;
    for (let i = 0; i < 3; i++) {
      const s = 25 + i * 37;
      const r = between([s, s + 58, s + 105, 680 + s, 760 + s], [0, 1.42, 1.12, 1.12, 0]);
      if (r > 0.02) {
        c.beginPath();
        c.arc(7.6 + 4.45 * i, 11.8, r, 0, 2 * Math.PI);
        c.fill();
      }
    }
  } else if (icon === "library") {
    for (let i = 0; i < 4; i++) {
      const s = [55, 165, 0, 110][i];
      c.save();
      c.translate(i % 2 ? 17.9 : 6.2, i < 2 ? 6.3 : 17.9);
      c.scale(
        between([s, s + 130, s + 230, s + 305, s + 365, s + 425, s + 500, s + 610], [1, 0.96, 0.62, 0.1, 0.37, 0.1, 0.78, 1]),
        1,
      );
      if (i === 0) {
        c.rotate(Math.PI / 4);
        box(-3.3, -3.3, 6.6, 6.6, 1.6);
      } else if (i === 1) {
        c.beginPath();
        c.moveTo(-4.1, 3.2);
        c.lineTo(0, -4);
        c.lineTo(4.1, 3.2);
        c.closePath();
        shape();
      } else if (i === 2) {
        c.beginPath();
        c.arc(0, 0, 3.9, 0, Math.PI * 2);
        shape();
      } else {
        box(-3.75, -3.75, 7.5, 7.5, 1.7);
      }
      c.restore();
    }
  } else if (icon === "goal") {
    const bounce = between([0, 90, 155, 265, 355, 450, 520, 635, 735], [1, 0.94, 0.92, 1, 1.055, 1.065, 1.03, 0.986, 1]);
    c.translate(12, 12);
    c.scale(bounce, bounce);
    c.translate(-12, -12);
    box(2.5, 2.5, 19, 19, 4.5);

    if (cutout) c.strokeStyle = cutout;
    const elbow = [0, 105, 160, 200, 290];
    const tip = [...elbow, 390, 465, 580];
    c.globalAlpha = between([0, 110, 160, 200, 245], [1, 1, 0, 0, 1]);
    c.beginPath();
    c.moveTo(7.5, 13);
    c.lineTo(between(elbow, [10.5, 10.5, 7.5, 7.5, 10.5]), between(elbow, [16.5, 16.5, 13, 13, 16.5]));
    c.lineTo(
      between(tip, [16.5, 10.5, 7.5, 7.5, 10.5, 15, 17.1, 16.5]),
      between(tip, [8, 16.5, 13, 13, 16.5, 10.125, 7.15, 8]),
    );
    c.stroke();
  } else {
    c.translate(12, 12);
    c.scale(between([0, 80, 180, 280], [1, 0.7, 1.07, 1]), 1);
    line(-9, -3.8, 9, -3.8);
    line(-9, 3.8, 9, 3.8);
  }

  c.restore();
}

export function RailGlyph({
  icon,
  size = 21,
  playKey = 0,
  color = "currentColor",
  cutout,
  strokeWidth = 1.65,
  className,
}: {
  icon: IconName;
  size?: number;
  playKey?: number;
  color?: string;
  cutout?: string;
  strokeWidth?: number;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastPlayKeyRef = useRef(playKey);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);

    const resolveColor = (value: string) => {
      if (value !== "currentColor") return value;
      try {
        return getComputedStyle(canvas).color || "#111112";
      } catch {
        return "#111112";
      }
    };

    const resolveCutout = () => {
      if (!cutout) return undefined;
      if (cutout === "auto") {
        try {
          const cssMuted = getComputedStyle(document.documentElement).getPropertyValue("--muted").trim();
          if (cssMuted) return cssMuted;
          return document.documentElement.classList.contains("dark") ? "#2b2c2e" : "#f2f3f5";
        } catch {
          return "#f2f3f5";
        }
      }
      return cutout;
    };

    const paint = (ms: number) => {
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);
      drawGlyph(ctx, icon, size, ms, resolveColor(color), resolveCutout(), strokeWidth);
    };

    const shouldAnimate = playKey !== lastPlayKeyRef.current && !isReducedMotion();
    lastPlayKeyRef.current = playKey;

    if (!shouldAnimate || typeof requestAnimationFrame === "undefined") {
      paint(0);
      return;
    }

    let rafId = 0;
    let start = 0;
    let cancelled = false;
    const duration = 900;

    const step = (now: number) => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.hidden) {
        paint(0);
        return;
      }
      if (!start) start = now;
      const elapsed = now - start;
      if (elapsed >= duration) {
        paint(0);
        return;
      }
      paint(elapsed);
      rafId = requestAnimationFrame(step);
    };

    paint(0);
    rafId = requestAnimationFrame(step);

    const onVisibility = () => {
      if (typeof document !== "undefined" && document.hidden) {
        cancelled = true;
        cancelAnimationFrame(rafId);
        paint(0);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [icon, size, playKey, color, cutout, strokeWidth]);

  return (
    <canvas
      ref={canvasRef}
      width={size}
      height={size}
      aria-hidden="true"
      style={{ width: size, height: size, pointerEvents: "none" }}
      className={className}
    />
  );
}
