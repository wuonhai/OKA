import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/utils.ts";
import { registerEscapeLayer } from "./controls.tsx";
import { GLASS_CLASS } from "./glass.ts";
import { Icon, type IconName } from "./icons.tsx";

const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

export const MENU_MOD = isMac ? "⌘" : "Ctrl";

export type ContextMenuEntry =
  | { type: "separator" }
  | {
      type?: "item";
      id: string;
      label: string;
      icon?: IconName;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    };

type MenuItemEntry = Exclude<ContextMenuEntry, { type: "separator" }>;

// Global mutual exclusion: opening any ContextMenu closes all other open ones.
const openClosers = new Set<() => void>();

export function closeAllContextMenus(): void {
  const list = Array.from(openClosers);
  openClosers.clear();
  for (const close of list) close();
}

export function ContextMenu({
  x,
  y,
  entries,
  onClose,
  testId,
  label = "快捷菜单",
}: {
  x: number;
  y: number;
  entries: ContextMenuEntry[];
  onClose: () => void;
  testId?: string;
  label?: string;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y });
  const [activeIdx, setActiveIdx] = useState<number>(-1);

  const actionable = entries.filter((e): e is MenuItemEntry => e.type !== "separator");

  // Register globally & close any previously open context menu
  useEffect(() => {
    const closeSelf = () => onCloseRef.current();
    const others = Array.from(openClosers);
    openClosers.clear();
    for (const closeOther of others) closeOther();
    openClosers.add(closeSelf);
    return () => {
      openClosers.delete(closeSelf);
    };
  }, []);

  // Viewport edge clamp with automatic upward flip and 12px safe margin
  useLayoutEffect(() => {
    const el = menuRef.current;
    const margin = 12;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const rect = el ? el.getBoundingClientRect() : { width: 184, height: 160 };
    const w = rect.width || 184;
    const h = rect.height || 160;
    const left = Math.max(margin, Math.min(vw - w - margin, x));
    const flipUp = y + h + margin > vh && y - h - margin >= 0;
    const rawTop = flipUp ? y - h : y;
    const top = Math.max(margin, Math.min(vh - h - margin, rawTop));
    setPos({ left, top });
  }, [x, y, entries.length]);

  useEffect(() => {
    const releaseEscapeLayer = registerEscapeLayer();
    const isInside = (target: EventTarget | null) =>
      Boolean(menuRef.current && target instanceof Node && menuRef.current.contains(target));

    const onMouseDown = (e: MouseEvent) => {
      if (!isInside(e.target)) onCloseRef.current();
    };
    const onScroll = () => onCloseRef.current();
    const onBlur = () => onCloseRef.current();
    const onResize = () => onCloseRef.current();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const enabledIndices: number[] = [];
        actionable.forEach((item, idx) => {
          if (!item.disabled) enabledIndices.push(idx);
        });
        if (!enabledIndices.length) return;
        e.preventDefault();
        e.stopPropagation();
        const curPos = enabledIndices.indexOf(activeIdx);
        const nextPos =
          e.key === "ArrowDown"
            ? (curPos + 1) % enabledIndices.length
            : (curPos - 1 + enabledIndices.length) % enabledIndices.length;
        setActiveIdx(enabledIndices[nextPos]);
        return;
      }
      if (e.key === "Enter" && activeIdx >= 0) {
        const item = actionable[activeIdx];
        if (item && !item.disabled) {
          e.preventDefault();
          e.stopPropagation();
          onCloseRef.current();
          item.onSelect();
        }
      }
    };

    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    return () => {
      releaseEscapeLayer();
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
    };
  }, [actionable, activeIdx]);

  if (typeof document === "undefined") return null;

  let itemCursor = -1;
  const menuNode = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      data-testid={testId}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      className={cn(
        "animate-pop-in fixed z-[70] flex min-w-[184px] flex-col gap-0.5 rounded-2xl border border-white/25 p-1.5 shadow-xl dark:border-white/12",
        GLASS_CLASS.menu,
      )}
    >
      {entries.map((entry, idx) => {
        if (entry.type === "separator") {
          return <hr key={`sep-${idx}`} className="my-1 border-border/70" />;
        }
        itemCursor += 1;
        const myIndex = itemCursor;
        const highlighted = activeIdx === myIndex && !entry.disabled;
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => {
              if (!entry.disabled) setActiveIdx(myIndex);
            }}
            onClick={() => {
              if (entry.disabled) return;
              onClose();
              entry.onSelect();
            }}
            className={cn(
              "flex h-[34px] w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 text-left text-[13px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40",
              entry.danger
                ? "text-destructive hover:bg-destructive/10"
                : "text-foreground hover:bg-black/6 dark:hover:bg-white/10",
              highlighted && (entry.danger ? "bg-destructive/10" : "bg-black/6 dark:bg-white/10"),
            )}
          >
            {entry.icon ? (
              <Icon
                name={entry.icon}
                size={14}
                className={cn("shrink-0", entry.danger ? "text-destructive" : "text-muted-foreground")}
              />
            ) : null}
            <span className="flex-1 whitespace-nowrap">{entry.label}</span>
            {entry.shortcut ? (
              <span className="ml-3 shrink-0 font-mono text-[11px] font-normal text-muted-foreground">
                {entry.shortcut}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );

  return createPortal(menuNode, document.body);
}
