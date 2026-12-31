import { Canvas, cleanup, createAnimatedValue, reduceMotion, type AnimatedNode, type CanvasRenderingContext2D } from "nsh";
import type { IconName } from "./icons";
import { ink } from "./controls";

// A fresh time value per button lets adjacent icons finish independently.
// The longest drawing (the last typing dot) settles after 859 ms.
export function createRailAnimation() {
  const time = createAnimatedValue(0);
  const play = () => {
    time.set(0);
    if (!reduceMotion()) void time.timing(900, { duration: 900, easing: "linear" });
  };
  cleanup(() => { void time.stop(); });
  return { time, play };
}

// Each drawing uses a 24 point grid. The clock is in milliseconds and runs on
// the host, so individual strokes can move without a TSX update per frame.
export function RailGlyph(props: {
  icon: IconName;
  size: number;
  time: AnimatedNode;
  color?: string;
  // A solid shape needs a contrasting checkmark or typing dots.
  cutout?: string;
  strokeWidth?: number;
}) {
  const between = (inputRange: number[], outputRange: number[]) => props.time.interpolate({ inputRange, outputRange });
  const draw = (c: CanvasRenderingContext2D, size: { width: number }) => {
    const unit = size.width / 26;
    c.scale(unit, unit);
    c.translate(1, 1);
    const cutout = props.cutout;
    c.strokeStyle = c.fillStyle = props.color ?? ink();
    c.lineWidth = props.strokeWidth ?? 1.65;
    c.lineJoin = c.lineCap = "round";
    const shape = () => {
      if (cutout) c.fill();
      c.stroke();
    };
    const line = (x: number, y: number, to: number, bottom: number) => {
      c.beginPath(); c.moveTo(x, y); c.lineTo(to, bottom); c.stroke();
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
      c.closePath(); shape();
    };
    if (props.icon === "search") {
      // The lens spins around the handle; its diagonal stays fixed.
      c.translate(10.5, 10.5);
      c.beginPath();
      const depth = between([0, 42, 88, 133, 185, 245, 317, 385, 455, 550, 655, 730],
        [8.2, 7, 0.55, 6, 8.2, 4.5, 0.5, 3.6, 5.8, 7.45, 8.05, 8.2]);
      c.ellipse(0, 0, 8.2, depth, Math.PI / 4, 0, 2 * Math.PI);
      c.stroke();
      line(5.8, 5.8, 11.5, 11.5);
    } else if (props.icon === "chat") {
      c.translate(0, between([0, 95, 185, 285, 455, 655, 830], [0, -2.2, -1.4, 0.9, 0, -0.45, 0]));
      c.beginPath(); c.moveTo(4.5, 16);
      c.bezierCurveTo(-1.1, 9.4, 4.8, 2.8, 12, 2.8);
      c.bezierCurveTo(18.1, 2.8, 22.2, 6.4, 22.2, 11.8);
      c.bezierCurveTo(22.2, 17.7, 16.6, 22.1, 8.3, 19.6);
      c.lineTo(2.8, 21.1); c.lineTo(4.5, 16); shape();
      if (cutout) c.fillStyle = cutout;
      for (let i = 0; i < 3; i++) {
        const t = 25 + i * 37;
        c.beginPath();
        c.arc(7.6 + 4.45 * i, 11.8, between([t, t + 58, t + 105, 680 + t, 760 + t],
          [0, 1.42, 1.12, 1.12, 0]), 0, 2 * Math.PI);
        c.fill();
      }
    } else if (props.icon === "library") {
      // Four independent shapes turn over in a staggered wave.
      for (let i = 0; i < 4; i++) {
        const t = [55, 165, 0, 110][i];
        c.save();
        c.translate(i % 2 ? 17.9 : 6.2, i < 2 ? 6.3 : 17.9);
        c.scale(between([t, t + 130, t + 230, t + 305, t + 365, t + 425, t + 500, t + 610],
          [1, 0.96, 0.62, 0.1, 0.37, 0.1, 0.78, 1]), 1);
        if (i === 0) { c.rotate(Math.PI / 4); box(-3.3, -3.3, 6.6, 6.6, 1.6); }
        if (i === 1) {
          c.beginPath(); c.moveTo(-4.1, 3.2); c.lineTo(0, -4);
          c.lineTo(4.1, 3.2); c.closePath(); shape();
        }
        if (i === 2) { c.beginPath(); c.arc(0, 0, 3.9, 0, Math.PI * 2); shape(); }
        if (i === 3) box(-3.75, -3.75, 7.5, 7.5, 1.7);
        c.restore();
      }
    } else if (props.icon === "goal") {
      const bounce = between([0, 90, 155, 265, 355, 450, 520, 635, 735],
        [1, 0.94, 0.92, 1, 1.055, 1.065, 1.03, 0.986, 1]);
      c.translate(12, 12);
      c.scale(bounce, bounce);
      c.translate(-12, -12);
      box(2.5, 2.5, 19, 19, 4.5);

      // Retrace the check through its elbow, then draw the two strokes in order.
      if (cutout) c.strokeStyle = cutout;
      const elbow = [0, 105, 160, 200, 290];
      const tip = [...elbow, 390, 465, 580];
      c.globalAlpha = between([0, 110, 160, 200, 245], [1, 1, 0, 0, 1]);
      c.beginPath(); c.moveTo(7.5, 13);
      c.lineTo(between(elbow, [10.5, 10.5, 7.5, 7.5, 10.5]), between(elbow, [16.5, 16.5, 13, 13, 16.5]));
      c.lineTo(between(tip, [16.5, 10.5, 7.5, 7.5, 10.5, 15, 17.1, 16.5]),
        between(tip, [8, 16.5, 13, 13, 16.5, 10.125, 7.15, 8]));
      c.stroke();
    } else if (props.icon === "feed") {
      const ticks = [0, 100, 185, 265, 355, 475, 610, 765];
      c.save();
      c.translate(between(ticks, [7, 7, 3, 2.5, 5, 6.8, 7, 7]), between(ticks, [2, 4, 3, 1, 1.5, 2, 2, 2]));
      c.scale(1, between(ticks, [1, 0.87, 1, 1.08, 1, 1.06, 1, 1]));
      box(0, 0, 15, 20, 2.4);
      c.save();
      c.globalAlpha = between([0, 128, 187, 445, 535, 670], [1, 1, 0, 0, 0.68, 1]);
      line(4, 5, 10.5, 5); line(4, 8.4, 8, 8.4);
      c.restore(); c.restore();
      c.save();
      c.globalAlpha = between([0, 170, 305, 393, 515, 640], [1, 1, 0, 0, 0.9, 1]);
      c.translate(2, 22);
      c.scale(1, between(ticks, [1, 0.94, 0.4, 0.1, 0.1, 0.17, 0.88, 1]));
      c.beginPath(); c.moveTo(5, -16); c.lineTo(2, -16); c.quadraticCurveTo(0, -16, 0, -13);
      c.lineTo(0, -3); c.quadraticCurveTo(0, 0, 3, 0); c.lineTo(7, 0); c.stroke();
      c.restore();
    } else {
      c.translate(12, 12);
      c.scale(between([0, 80, 180, 280], [1, 0.7, 1.07, 1]), 1);
      line(-9, -3.8, 9, -3.8); line(-9, 3.8, 9, 3.8);
    }
  };
  return <Canvas draw={draw} style={{ width: props.size, height: props.size, pointerEvents: "none" }} />;
}
