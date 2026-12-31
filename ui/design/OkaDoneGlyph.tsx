import {
  Canvas,
  cleanup,
  createAnimatedValue,
  reduceMotion,
  View,
  type AnimatedNode,
  type CanvasRenderingContext2D,
} from "nsh";

export const OKA_DONE_DURATION = 1320;

export function createOkaDoneAnimation() {
  const time = createAnimatedValue(0);
  const play = () => {
    void time.stop();
    if (reduceMotion()) {
      time.set(OKA_DONE_DURATION);
      return;
    }
    time.set(0);
    void time.timing(OKA_DONE_DURATION, { duration: OKA_DONE_DURATION, easing: "linear" });
  };
  const reset = () => {
    void time.stop();
    time.set(0);
  };
  const complete = () => {
    void time.stop();
    time.set(OKA_DONE_DURATION);
  };
  cleanup(() => {
    void time.stop();
  });
  return { time, play, reset, complete };
}

export function OkaLogoMark(props: {
  size: number;
  tone?: "light" | "dark";
}) {
  const dark = props.tone === "dark";
  const draw = (c: CanvasRenderingContext2D, size: { width: number }) => {
    const scale = size.width / 22.6;
    c.translate(size.width / 2, size.width / 2);
    c.scale(scale, scale);
    const ringGrad = c.createLinearGradient(4, -11, 4, 11);
    ringGrad.addColorStop(0, dark ? "#58a8ff" : "#388bff");
    ringGrad.addColorStop(1, dark ? "#1c64e8" : "#1142b0");
    c.strokeStyle = ringGrad;
    c.lineWidth = 4.8;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    c.arc(0, 0, 8.9, 0.328122, 5.955063);
    c.stroke();
  };
  return <Canvas draw={draw} style={{ width: props.size, height: props.size, pointerEvents: "none" }} />;
}

export function OkaDoneGlyph(props: {
  size: number;
  time: AnimatedNode;
  tile?: boolean;
  tone?: "light" | "dark";
  testID?: string;
  accessibilityLabel?: string;
}) {
  const dark = props.tone === "dark";
  const between = (inputRange: number[], outputRange: number[]) =>
    props.time.interpolate({ inputRange, outputRange });

  const draw = (c: CanvasRenderingContext2D, size: { width: number }) => {
    const unit = size.width / 36;
    c.scale(unit, unit);

    if (props.tile) {
      c.save();
      c.fillStyle = "#ffffff";
      c.beginPath();
      c.arc(8.4, 8.4, 8.4, Math.PI, 1.5 * Math.PI);
      c.arc(27.6, 8.4, 8.4, 1.5 * Math.PI, 0);
      c.arc(27.6, 27.6, 8.4, 0, 0.5 * Math.PI);
      c.arc(8.4, 27.6, 8.4, 0.5 * Math.PI, Math.PI);
      c.closePath();
      c.fill();
      c.restore();
    }

    // 4-stage kinetic morph: spin & contract to dot -> stretch to curved line -> bloom back to broken O.
    const rotRange = [0, 120, 240, 350, 420, 560, 680, 820, 920, 980, 1320];
    const rot = between(
      rotRange,
      [0, 1.504, 4.472, 7.596, 8.713, 9.934, 11.104, 12.168, 12.631, 12.566371, 12.566371],
    );
    const endAngle = between(
      rotRange,
      [5.955063, 5.128122, 2.946122, 0.363122, 0.433122, 2.248122, 3.906122, 5.494122, 5.957122, 5.955063, 5.955063],
    );
    const breath = between(
      [0, 180, 380, 600, 860, 960, 1080, 1160, 1320],
      [1, 0.96, 0.935, 0.975, 0.99, 1.048, 0.992, 1, 1],
    );

    c.save();
    c.translate(18, 18);
    c.scale(breath, breath);
    c.rotate(rot);
    const ringGrad = c.createLinearGradient(4, -11, 4, 11);
    ringGrad.addColorStop(0, dark ? "#58a8ff" : "#388bff");
    ringGrad.addColorStop(1, dark ? "#1c64e8" : "#1142b0");
    c.strokeStyle = ringGrad;
    c.lineWidth = 4.8;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    c.arc(0, 0, 8.9, 0.328122, endAngle);
    c.stroke();
    c.restore();

    // Centered checkmark draws across the core hole as the restored O settles.
    c.save();
    c.globalAlpha = between([0, 865, 895, 1320], [0, 0, 1, 1]);
    const checkGrad = c.createLinearGradient(18, 14, 18, 22);
    checkGrad.addColorStop(0, dark ? "#8ecaff" : "#388bff");
    checkGrad.addColorStop(1, dark ? "#4396ff" : "#1142b0");
    c.strokeStyle = checkGrad;
    c.lineWidth = dark ? 3.0 : 2.9;
    c.lineCap = "round";
    c.lineJoin = "round";

    const elbowX = between([0, 880, 1015, 1320], [14.5, 14.5, 16.9, 16.9]);
    const elbowY = between([0, 880, 1015, 1320], [18.3, 18.3, 20.7, 20.7]);
    const tipRange = [0, 880, 1015, 1090, 1165, 1215, 1245, 1290, 1320];
    const tipX = between(tipRange, [14.5, 14.5, 16.9, 18.8, 20.7, 21.85, 21.95, 21.7, 21.7]);
    const tipY = between(tipRange, [18.3, 18.3, 20.7, 18.8, 16.9, 15.75, 15.65, 15.9, 15.9]);

    c.beginPath();
    c.moveTo(14.5, 18.3);
    c.lineTo(elbowX, elbowY);
    c.lineTo(tipX, tipY);
    c.stroke();
    c.restore();
  };

  const canvas = <Canvas draw={draw} style={{ width: props.size, height: props.size, pointerEvents: "none" }} />;
  if (props.testID || props.accessibilityLabel) {
    return (
      <View
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        style={{ width: props.size, height: props.size }}
      >
        {canvas}
      </View>
    );
  }
  return canvas;
}
