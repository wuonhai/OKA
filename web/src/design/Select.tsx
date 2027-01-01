import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/utils.ts";
import { registerEscapeLayer } from "./controls.tsx";
import { GLASS_CLASS } from "./glass.ts";
import { Icon } from "./icons.tsx";

export interface GlassSelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
}

export function GlassSelect<T extends string = string>({
  value,
  options,
  onChange,
  placeholder = "请选择…",
  disabled = false,
  className,
  menuClassName,
  testId,
  "aria-label": ariaLabel,
}: {
  value: T;
  options: Array<GlassSelectOption<T>>;
  onChange: (next: T) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  menuClassName?: string;
  testId?: string;
  "aria-label"?: string;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number }>({
    left: 12,
    top: 12,
    width: 180,
    maxHeight: 280,
  });

  const selectedIdx = options.findIndex((o) => o.value === value);
  const selected = selectedIdx >= 0 ? options[selectedIdx] : undefined;

  const openMenu = () => {
    if (disabled) return;
    setActiveIdx(selectedIdx >= 0 ? selectedIdx : Math.max(0, options.findIndex((o) => !o.disabled)));
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const margin = 12;
    const gap = 6;
    const rect = triggerRef.current.getBoundingClientRect();
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const measuredW = menuRef.current?.offsetWidth ?? Math.max(rect.width, 160);
    const measuredH = menuRef.current?.scrollHeight ?? Math.min(280, options.length * 38 + 12);
    const width = Math.max(rect.width, Math.min(vw - margin * 2, measuredW));
    const spaceBelow = vh - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const flipUp = spaceBelow < Math.min(measuredH, 220) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(280, flipUp ? spaceAbove : spaceBelow));
    const actualH = Math.min(measuredH, maxHeight);
    const left = Math.max(margin, Math.min(vw - width - margin, rect.left));
    const rawTop = flipUp ? rect.top - gap - actualH : rect.bottom + gap;
    const top = Math.max(margin, Math.min(vh - actualH - margin, rawTop));
    setPos({ left, top, width, maxHeight });
  }, [open, options.length]);

  useEffect(() => {
    if (!open) return;
    const releaseEscapeLayer = registerEscapeLayer();
    const isInside = (target: EventTarget | null) =>
      Boolean(
        (menuRef.current && target instanceof Node && menuRef.current.contains(target)) ||
          (triggerRef.current && target instanceof Node && triggerRef.current.contains(target)),
      );

    const onMouseDown = (e: MouseEvent) => {
      if (!isInside(e.target)) setOpen(false);
    };
    const onResize = () => setOpen(false);
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      const enabled: number[] = [];
      options.forEach((o, i) => {
        if (!o.disabled) enabled.push(i);
      });
      if (!enabled.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const cur = enabled.indexOf(activeIdx);
        setActiveIdx(enabled[(cur + 1) % enabled.length]);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const cur = enabled.indexOf(activeIdx);
        setActiveIdx(enabled[(cur - 1 + enabled.length) % enabled.length]);
      } else if (e.key === "Home") {
        e.preventDefault();
        setActiveIdx(enabled[0]);
      } else if (e.key === "End") {
        e.preventDefault();
        setActiveIdx(enabled[enabled.length - 1]);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const opt = options[activeIdx];
        if (opt && !opt.disabled) {
          onChange(opt.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };

    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      releaseEscapeLayer();
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, options, activeIdx, onChange]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            openMenu();
          }
        }}
        className={cn(
          "inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-between gap-2 rounded-xl border border-border/70 bg-background px-3 py-1.5 text-left text-xs font-medium text-foreground transition hover:bg-muted/80 active:scale-[0.985] disabled:cursor-not-allowed disabled:opacity-45",
          className,
        )}
      >
        <span className={cn("min-w-0 flex-1 truncate", !selected && "text-muted-foreground")}>
          {selected ? selected.label : placeholder}
        </span>
        <Icon
          name="chevronDown"
          size={14}
          className={cn("shrink-0 text-muted-foreground transition-transform duration-150", open && "rotate-180")}
        />
      </button>

      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              role="listbox"
              aria-label={ariaLabel}
              style={{
                left: pos.left,
                top: pos.top,
                minWidth: pos.width,
                maxHeight: pos.maxHeight,
              }}
              className={cn(
                "oka-thin-scroll animate-pop-in fixed z-[75] flex flex-col gap-0.5 overflow-y-auto rounded-2xl border border-white/25 p-1.5 shadow-xl dark:border-white/12",
                GLASS_CLASS.menu,
                menuClassName,
              )}
            >
              {options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isActive = idx === activeIdx && !opt.disabled;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => {
                      if (!opt.disabled) setActiveIdx(idx);
                    }}
                    onClick={() => {
                      if (opt.disabled) return;
                      onChange(opt.value);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                    className={cn(
                      "flex min-h-8 w-full cursor-pointer items-center justify-between gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-xs transition disabled:cursor-not-allowed disabled:opacity-40",
                      isSelected
                        ? "bg-primary/12 font-semibold text-primary"
                        : "text-foreground hover:bg-black/6 dark:hover:bg-white/10",
                      isActive && !isSelected && "bg-black/6 dark:bg-white/10",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate">{opt.label}</div>
                      {opt.description ? (
                        <div className="truncate text-[10.5px] font-normal text-muted-foreground">
                          {opt.description}
                        </div>
                      ) : null}
                    </div>
                    {isSelected ? <Icon name="check" size={13} className="shrink-0 text-primary" /> : null}
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
