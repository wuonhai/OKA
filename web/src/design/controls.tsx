import React, { createContext, useContext, useEffect, useRef } from "react";
import { cn } from "../lib/utils.ts";
import { Icon, type IconName } from "./icons.tsx";
import { OkaLogoMark } from "./OkaDoneGlyph.tsx";

export function Avatar({
  size = 40,
  src,
  preview,
  className,
}: {
  size?: number;
  src?: string;
  preview?: string;
  className?: string;
}) {
  const img = preview || src;
  if (img) {
    return (
      <img
        src={img}
        alt="oka avatar"
        style={{ width: size, height: size }}
        className={cn("shrink-0 rounded-full object-cover ring-1 ring-black/10 dark:ring-white/15", className)}
      />
    );
  }
  return (
    <div
      style={{ width: size, height: size }}
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-white shadow-sm ring-1 ring-black/8 dark:bg-[#2b2c2e] dark:ring-white/10",
        className,
      )}
    >
      <OkaLogoMark size={Math.round(size * 0.64)} />
    </div>
  );
}

export function Pill({
  label,
  onClick,
  primary,
  danger,
  disabled,
  icon,
  testId,
  className,
  type = "button",
  title,
}: {
  label: string;
  onClick?: () => void;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  icon?: IconName;
  testId?: string;
  className?: string;
  type?: "button" | "submit";
  title?: string;
}) {
  return (
    <button
      type={type}
      title={title}
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition active:scale-95 disabled:cursor-not-allowed disabled:opacity-45",
        primary
          ? "bg-foreground text-background hover:opacity-90"
          : danger
            ? "bg-destructive text-destructive-foreground hover:opacity-90"
            : "bg-muted text-foreground hover:bg-black/8 dark:hover:bg-white/12",
        className,
      )}
    >
      {icon ? <Icon name={icon} size={13} /> : null}
      <span>{label}</span>
    </button>
  );
}

export function RoundButton({
  icon,
  label,
  onClick,
  size = 32,
  glyph = 16,
  elevated,
  className,
  testId,
  disabled,
}: {
  icon: IconName;
  label: string;
  onClick?: () => void;
  size?: number;
  glyph?: number;
  elevated?: boolean;
  className?: string;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      style={{ width: size, height: size }}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground transition hover:bg-muted active:scale-95 disabled:cursor-not-allowed disabled:opacity-45",
        elevated && "bg-card shadow-sm ring-1 ring-border",
        className,
      )}
    >
      <Icon name={icon} size={glyph} />
    </button>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-[26px] w-[44px] shrink-0 cursor-pointer items-center rounded-full p-[3px] transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-primary" : "bg-[#c2c4c9] dark:bg-[#4c4f57]",
      )}
    >
      <span
        className={cn(
          "size-5 rounded-full bg-white shadow-sm transition-transform",
          checked ? "translate-x-[18px]" : "translate-x-0",
        )}
      />
    </button>
  );
}

export function SectionGroup({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("divide-y divide-border/70 rounded-2xl bg-[#ededee] px-4 dark:bg-muted", className)}>
      {children}
    </div>
  );
}

export function TrackingPulse({
  active = true,
  colorClass = "bg-emerald-500",
  className,
  label,
}: {
  active?: boolean;
  colorClass?: string;
  className?: string;
  label?: string;
}) {
  return (
    <span
      role={label ? "status" : undefined}
      aria-label={label}
      className={cn("relative inline-flex size-2 shrink-0 items-center justify-center", className)}
    >
      {active ? (
        <span className={cn("animate-pulse-breathe absolute inset-0 rounded-full opacity-60", colorClass)} />
      ) : null}
      <span className={cn("relative size-2 rounded-full", active ? colorClass : "bg-muted-foreground/45")} />
    </span>
  );
}

export function UsageMeter({
  percent,
  colorClass = "bg-primary",
  className,
  label,
}: {
  percent: number;
  colorClass?: string;
  className?: string;
  label?: string;
}) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      className={cn("h-1.5 overflow-hidden rounded-full bg-black/10 dark:bg-white/15", className)}
    >
      <div
        className={cn("animate-meter-fill h-full rounded-full transition-[width] duration-300", colorClass)}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

// Stitch PR #3: Modal stack using depth context + sequence so Escape closes ONLY
// the topmost modal whether nested inside JSX (child effects fire before parent) or siblings.
const ModalDepthContext = createContext(0);
interface StackEntry {
  token: symbol;
  depth: number;
  seq: number;
}
const modalStack: StackEntry[] = [];
let modalSeq = 0;

// Shared Escape-layer interceptors for floating popovers (GlassSelect, ContextMenu)
// so Escape always closes the topmost floating layer before any ModalShell,
// regardless of window listener registration order.
const escapeInterceptors: symbol[] = [];

export function registerEscapeLayer(): () => void {
  const layer = Symbol("escape-layer");
  escapeInterceptors.push(layer);
  return () => {
    const idx = escapeInterceptors.lastIndexOf(layer);
    if (idx >= 0) escapeInterceptors.splice(idx, 1);
  };
}

export function isTopEscapeLayer(layer?: symbol): boolean {
  if (!escapeInterceptors.length) return true;
  if (!layer) return false;
  return escapeInterceptors[escapeInterceptors.length - 1] === layer;
}

export function hasEscapeLayer(): boolean {
  return escapeInterceptors.length > 0;
}

function isTopModal(token: symbol): boolean {
  if (!modalStack.length) return false;
  let top = modalStack[0];
  for (let i = 1; i < modalStack.length; i++) {
    const cur = modalStack[i];
    if (cur.depth > top.depth || (cur.depth === top.depth && cur.seq > top.seq)) {
      top = cur;
    }
  }
  return top.token === token;
}

export function ModalShell({
  onClose,
  children,
  className,
  testId,
  label,
  role = "dialog",
}: {
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
  testId?: string;
  label?: string;
  role?: "dialog" | "alertdialog";
}) {
  const depth = useContext(ModalDepthContext);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const token = Symbol("modal");
    modalStack.push({ token, depth, seq: ++modalSeq });
    const prevFocus = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (hasEscapeLayer() || !isTopModal(token)) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      const idx = modalStack.findIndex((e) => e.token === token);
      if (idx >= 0) modalStack.splice(idx, 1);
      if (prevFocus && typeof prevFocus.focus === "function" && prevFocus.isConnected) {
        try {
          prevFocus.focus({ preventScroll: true });
        } catch {
          // ignore
        }
      }
    };
  }, [depth]);

  return (
    <ModalDepthContext.Provider value={depth + 1}>
      <div
        data-testid={testId}
        role={role}
        aria-modal="true"
        aria-label={label}
        className="animate-scrim-in fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[2px]"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          className={cn(
            "animate-dialog-in flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-[26px] border border-border bg-card shadow-2xl",
            className,
          )}
        >
          {children}
        </div>
      </div>
    </ModalDepthContext.Provider>
  );
}
