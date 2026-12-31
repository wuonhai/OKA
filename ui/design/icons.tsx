import { Image, View } from "nsh";

const STROKE_PATHS = {
  wand: "m3 18 12-12 3 3L6 21Zm8-8 3 3M5 3v5M2.5 5.5h5M19 14v5m-2.5-2.5h5M20 2v3m-1.5-1.5h3",
  pin: "M8 3h8v2l-1 1v4l4 4v1H5v-1l4-4V6L8 5ZM12 15v7",
  archive: "M2 4h20v4H2ZM4 8v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M9 12h6",
  heart: "M12 21S2 15.1 2 8.7a5.4 5.4 0 0 1 10-2.9 5.4 5.4 0 0 1 10 2.9C22 15.1 12 21 12 21Z",
  people: "M12 12a4 4 0 1 0 0-8 4 4 0 1 0 0 8ZM5 20a7 5 0 0 1 14 0ZM4 6a3 3 0 0 0 0 6M20 6a3 3 0 0 1 0 6M1 19a4 4 0 0 1 3-4M23 19a4 4 0 0 0-3-4",
  dollar: "M12 2v3m0 14v3M17 6a9 9 0 0 0-6-1c-5 0-6 6-1 6.7l4 .6c5 .8 4 6.7-1 6.7-3 0-5-.5-6-1.5",
  briefcase: "M4 6h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V8q0-2 2-2ZM8 6V4q0-1 1-1h6q1 0 1 1v2M2 12q10 3 20 0",
  palette: "M12 2a10 10 0 0 0 0 20c4 0 2-3 2-5a2 2 0 0 1 2-2h2c7 0 4-13-6-13ZM6 12v.3M9 7v.3M14 6v.3M18 10v.3",
  laptop: "M4 16V5h16v11M4 16h16l2 3H2Z",
  bulb: "M9 19h6m-5 3h4M8 16c0-3-3-3-3-8a7 7 0 0 1 14 0c0 5-3 5-3 8q0 1-1 1H9q-1 0-1-1Z",
  feed: "M5 22a3 3 0 0 1-3-3V8q0-2 2-2h3M5 22q2 0 2-3V4q0-2 2-2h11q2 0 2 2v15q0 3-3 3ZM11 7h7m-7 3h5",
  connect: "M6 20c-4 0-5-3-3-7L5 7q1-3 3-3M15 3c-4 0-5 4-5 7-1 3-4 6-2 9q1 3 4 2l3-1 2 1q4 0 5-4c0-2-2-4-2-7q-1-7-5-7Z",
  library: "M7 2a4 4 0 1 0 .01 8A4 4 0 0 0 7 2Zm10.5.5L22 10h-9ZM5 14h3q2 0 2 2v4q0 2-2 2H5q-2 0-2-2v-4q0-2 2-2Zm12-1 5 4.5-5 4.5-4-4.5Z",
  addBox: "M7 2.5h10q4.5 0 4.5 4.5v10q0 4.5-4.5 4.5H7q-4.5 0-4.5-4.5V7q0-4.5 4.5-4.5ZM7 12h10m-5-5v10",
  goal: "M7 2.5h10q4.5 0 4.5 4.5v10q0 4.5-4.5 4.5H7q-4.5 0-4.5-4.5V7q0-4.5 4.5-4.5ZM7.5 13l3 3.5L16.5 8",
  phone: "M6 2c-2 0-4 3-4 5 1 7 8 14 15 15 2 0 5-2 5-4l-4-4q-1-1-2 0l-2 2q-4-2-6-6l2-2q1-1 0-2Z",
  menu: "M2.5 8h19m-19 8h19",
  keyboard: "M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8",
  globe: "M12 22a10 10 0 1 0 0-20 10 10 0 1 0 0 20ZM2 12h20M12 2c-6 4-6 16 0 20 6-4 6-16 0-20Z",
  doc: "M6 2h12q3 0 3 3v14q0 3-3 3H6q-3 0-3-3V5q0-3 3-3ZM7 8h10m-10 4h7",
  photo: "M5 4h14q3 0 3 3v10q0 3-3 3H5q-3 0-3-3V7q0-3 3-3ZM3 17l6-6 5 5 4-4 4 4M16 9a1 1 0 1 0 0-2 1 1 0 1 0 0 2Z",
  video: "M9 8h11q2 0 2 2v9q0 2-2 2H9q-2 0-2-2v-9q0-2 2-2ZM3 16V6q0-2 2-2h11M13 12l4 2.5-4 2.5Z",
  audio: "M3 9v6M8 2v20M13 5v14M18 8v8M22 10v4",
  folder: "M2 18V6q0-2 2-2h5l3 2h8q2 0 2 2v10q0 2-2 2H4q-2 0-2-2ZM2 9h20",
  sort: "M2 6h20M5 12h14M8 18h8",
  trash: "M3 6h18M6 6l1 15h10l1-15M9 6V3h6v3M10 10v7m4-7v7",
  chat: "M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z",
  calendar: "M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 14v2.5l1.8 1.2",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
  newChat: "M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z",
  search: "M21 21l-4.35-4.35M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z",
  clip: "M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48",
  mic: "M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3zM19 10v2a7 7 0 0 1-14 0v-2M12 19v4M8 23h8",
  sendUp: "M12 19V5M5 12l7-7 7 7",
  copy: "M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2M16 4h2a2 2 0 0 1 2 2v4M8 4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2H8V4z",
  download: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3",
  eye: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  quote: "M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1zM15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z",
  table: "M3 3h18v18H3zM3 9h18M3 15h18M9 3v18",
  plus: "M12 5v14M5 12h14",
  refresh: "M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15",
  chevronRight: "M9 18l6-6-6-6",
  chevronDown: "M6 9l6 6 6-6",
  chevronLeft: "M15 18l-6-6 6-6",
  close: "M18 6L6 18M6 6l12 12",
  check: "M20 6L9 17l-5-5",
  dots: "M12 5v.01M12 12v.01M12 19v.01",
  dotsH: "M5 12h.01M12 12h.01M19 12h.01",
  checkSquare: "M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11",
  sun: "M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z",
  moon: "M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z",
  undo: "M3 7v6h6M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13",
  sidebar: "M6 3.5h12a4.5 4.5 0 0 1 4.5 4.5v8a4.5 4.5 0 0 1-4.5 4.5H6A4.5 4.5 0 0 1 1.5 16V8A4.5 4.5 0 0 1 6 3.5ZM7.5 6.5v11",
  bug: "M6 11a6 6 0 0 1 12 0v4a6 6 0 0 1-12 0zM9 5 7 2m8 3 2-3M6 11H3L2 9m16 2h3l1-2M6 15H2m16 0h4M7 18l-3 1-1 2m14-3 3 1 1 2M6 10h12m-6 1v10",
  external: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3",
  repeat: "M17 1l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  brain: "M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-1.54zM14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-1.54z",
  cpu: "M4 4h16v16H4zM9 9h6v6H9zM9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3",
  plug: "M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z",
  radio: "M4.9 19.1C1 15.2 1 8.8 4.9 4.9M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5M19.1 4.9c3.9 3.9 3.9 10.2 0 14.1M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  smartphone: "M5 2h14a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM12 18h.01",
  sliders: "M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6",
  sparkles: "M12 3l1.9 5.8L20 10.5l-5.2 3.4L16.5 20 12 16.4 7.5 20l1.7-6.1L4 10.5l6.1-1.7L12 3z",
  smile: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01",
  zoomIn: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35M11 8v6M8 11h6",
  zoomOut: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35M8 11h6",
} as const;

export type IconName = keyof typeof STROKE_PATHS;

function svgUri(svg: string): string {
  return "data:image/svg+xml," + encodeURIComponent(svg);
}

export function Icon(props: {
  name: IconName;
  size?: number;
  color?: string;
  strokeWidth?: number;
  filled?: boolean;
}) {
  const s = () => props.size ?? 18;
  const src = () => svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${s()}" height="${s()}" viewBox="0 0 24 24" fill="${props.filled ? props.color : "none"}" stroke="${props.color ?? "#52525b"}" stroke-width="${props.strokeWidth ?? 1.75}" stroke-linecap="round" stroke-linejoin="round"><path d="${STROKE_PATHS[props.name]}"/>${props.filled && props.name === "goal" ? `<path d="M7.5 13l3 3.5L16.5 8" fill="none" stroke="${props.color === "#ffffff" ? "#050505" : "#ffffff"}"/>` : ""}</svg>`,
  );
  return <Image fadeDuration={0} src={src()} style={{ width: s(), height: s() }} />;
}

export function FileTypeIcon(props: { filename: string; size?: number }) {
  const s = props.size ?? 24;
  const lower = props.filename.toLowerCase();
  let bg = "#2563eb";
  let label = lower.match(/\.([a-z0-9]+)$/)?.[1]?.slice(0,3).toUpperCase() || "TXT";
  if (lower.endsWith(".pdf")) {
    bg = "#dc2626";
    label = "PDF";
  } else if (lower.endsWith(".xlsx") || lower.endsWith(".csv")) {
    bg = "#168352";
    label = "XLS";
  } else if (lower.endsWith(".json")) {
    bg = "#d97706";
    label = "{}";
  } else if (lower.endsWith(".md")) {
    bg = "#2563eb";
    label = "MD";
  } else if (lower.endsWith(".html")) {
    bg = "#ea580c";
    label = "HTM";
  }
  const src = svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><path d="M6 3h10l6 6v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" fill="${bg}" fill-opacity="0.12" stroke="${bg}" stroke-width="1.6"/><path d="M16 3v6h6" fill="none" stroke="${bg}" stroke-width="1.6" stroke-linejoin="round"/><text x="13" y="20" text-anchor="middle" font-family="system-ui,sans-serif" font-size="7.5" font-weight="700" fill="${bg}">${label}</text></svg>`,
  );
  return <Image fadeDuration={0} src={src} style={{ width: s, height: s }} />;
}

/** Crisp vector QR code graphic for payment/pairing cards. */
export function QrMatrixGraphic(props: { size?: number; seed?: string }) {
  const s = props.size ?? 116;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 25 25" shape-rendering="crispEdges">
    <rect width="25" height="25" fill="#ffffff"/>
    <path fill="#18181b" d="M1,1h7v7h-7zM2,2v5h5v-5zM3,3h3v3h-3z M17,1h7v7h-7zM18,2v5h5v-5zM19,3h3v3h-3z M1,17h7v7h-7zM2,18v5h5v-5zM3,19h3v3h-3z M10,2h2v2h-2zM14,1h1v3h-1zM10,6h4v2h-4zM12,9h3v2h-3zM2,10h3v2h-3zM7,10h2v4h-2zM10,12h2v3h-2zM14,12h4v2h-4zM20,10h3v3h-3zM10,16h3v2h-3zM15,15h3v3h-3zM20,15h2v4h-2zM10,20h2v3h-2zM14,19h2v4h-2zM18,20h4v3h-4zM22,19h2v2h-2z"/>
  </svg>`;
  return (
    <View class="items-center justify-center rounded-xl border border-border bg-white p-2 shadow-xs">
      <Image fadeDuration={0} src={svgUri(svg)} style={{ width: s, height: s }} />
    </View>
  );
}

/** Colored square category icon badge for Buddy-style Settings sidebar. */
export function CategoryBadge(props: { icon: IconName; bg: string }) {
  return (
    <View
      class="size-6 items-center justify-center rounded-md"
      style={{ backgroundColor: props.bg }}
    >
      <Icon name={props.icon} size={13} color="#ffffff" strokeWidth={2} />
    </View>
  );
}

/** Crisp SVG media placeholder card for the 4-column Media Gallery in mock mode. */
export function MediaTileArtwork(props: { variant: number; title: string }) {
  const palettes = [
    ["#dbeafe", "#60a5fa", "#1e3a8a"],
    ["#dcfce7", "#34d399", "#065f46"],
    ["#fef3c7", "#fbbf24", "#78350f"],
    ["#f3e8ff", "#a78bfa", "#4c1d95"],
  ];
  const [c1, c2, c3] = palettes[props.variant % palettes.length];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>
    <rect width="240" height="240" fill="url(#g)"/>
    <circle cx="176" cy="64" r="34" fill="#ffffff" fill-opacity="0.35"/>
    <path d="M0 175 Q60 120 120 155 T240 135 L240 240 L0 240 Z" fill="${c3}" fill-opacity="0.38"/>
    <path d="M0 198 Q85 150 160 185 T240 170 L240 240 L0 240 Z" fill="${c3}" fill-opacity="0.62"/>
  </svg>`;
  return (
    <Image
      fadeDuration={0}
      src={svgUri(svg)}
      style={{ width: "100%", height: "100%" }}
    />
  );
}
