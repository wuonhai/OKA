import React, { useEffect } from "react";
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
        "flex shrink-0 items-center justify-center rounded-full bg-white shadow-sm ring-1 ring-black/8 dark:bg-[#1e222b] dark:ring-white/10",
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
}) {
  return (
    <button
      type={type}
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition active:scale-95 disabled:cursor-not-allowed disabled:opacity-45",
        primary
          ? "bg-foreground text-background hover:opacity-90"
          : danger
            ? "bg-destructive/12 text-destructive hover:bg-destructive/20"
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

export function ModalShell({
  onClose,
  children,
  className,
  testId,
  label,
}: {
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
  testId?: string;
  label?: string;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-3 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={cn(
          "animate-pop-in flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-[26px] border border-border bg-card shadow-2xl",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}
