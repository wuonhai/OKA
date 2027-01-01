import React, { useEffect, useRef, useState } from "react";
import { registerEscapeLayer } from "../../design/controls.tsx";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon, type IconName } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import type { AppRoute } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";
import { NavGlyph } from "./SidebarRail.tsx";

const PRIMARY_MOBILE_TABS: Array<{ id: AppRoute; label: string; icon: IconName }> = [
  { id: "chat", label: "聊天", icon: "chat" },
  { id: "plugins", label: "插件", icon: "plug" },
  { id: "schedules", label: "定时", icon: "calendar" },
  { id: "library", label: "交付", icon: "library" },
];

export function MobileBottomNav({
  route,
  onNavigate,
  onOpenSettings,
}: {
  route: AppRoute;
  onNavigate: (id: AppRoute | "search") => void;
  onOpenSettings: () => void;
}) {
  const [playKeys, setPlayKeys] = useState<Record<string, number>>({});
  const [moreOpen, setMoreOpen] = useState(false);
  const prevRouteRef = useRef<AppRoute>(route);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const liveChannels = useStore(workspaceStore, (s) => s.liveStatus?.activeChannels ?? null);
  const connectedChannelsCount = useStore(
    settingsStore,
    (s) => s.channels.filter((c) => c.connected || c.status === "online" || c.status === "bound").length,
  );
  const hasActiveChannel = liveChannels ? liveChannels.length > 0 : connectedChannelsCount > 0;

  const bump = (id: string) => {
    setPlayKeys((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
  };

  useEffect(() => {
    if (prevRouteRef.current !== route) {
      bump(route);
      prevRouteRef.current = route;
    }
  }, [route]);

  useEffect(() => {
    if (!moreOpen) return;
    const releaseEscape = registerEscapeLayer();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (menuRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      setMoreOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setMoreOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      releaseEscape();
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [moreOpen]);

  const moreActive = moreOpen || route === "channels" || route === "goals";

  const pickMore = (action: () => void) => {
    setMoreOpen(false);
    action();
  };

  return (
    <div className="relative z-30 shrink-0">
      {moreOpen ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="更多导航"
          data-testid="mobile-more-menu"
          className={cn(
            "animate-pop-in absolute bottom-[calc(100%+8px)] right-2.5 z-50 flex min-w-[168px] flex-col gap-0.5 rounded-2xl border border-border/80 p-1.5 shadow-xl",
            GLASS_CLASS.menu,
          )}
        >
          <button
            type="button"
            role="menuitem"
            data-testid="mobile-more-search"
            onClick={() => pickMore(() => onNavigate("search"))}
            className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-left text-sm text-foreground transition hover:bg-muted/80"
          >
            <Icon name="search" size={16} className="shrink-0 text-muted-foreground" />
            <span>搜索</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="mobile-more-channels"
            onClick={() => pickMore(() => onNavigate("channels"))}
            className={cn(
              "flex min-h-10 cursor-pointer items-center justify-between gap-2.5 rounded-xl px-3 text-left text-sm transition hover:bg-muted/80",
              route === "channels" ? "bg-muted font-medium text-foreground" : "text-foreground",
            )}
          >
            <span className="flex items-center gap-2.5">
              <Icon name="radio" size={16} className="shrink-0 text-muted-foreground" />
              <span>远程</span>
            </span>
            {hasActiveChannel ? <span className="size-2 shrink-0 rounded-full bg-emerald-500" /> : null}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="mobile-more-goals"
            onClick={() => pickMore(() => onNavigate("goals"))}
            className={cn(
              "flex min-h-10 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-left text-sm transition hover:bg-muted/80",
              route === "goals" ? "bg-muted font-medium text-foreground" : "text-foreground",
            )}
          >
            <Icon name="goal" size={16} className="shrink-0 text-muted-foreground" />
            <span>目标</span>
          </button>
          <div className="my-1 h-px bg-border/70" />
          <button
            type="button"
            role="menuitem"
            data-testid="mobile-more-settings"
            onClick={() => pickMore(onOpenSettings)}
            className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-left text-sm text-foreground transition hover:bg-muted/80"
          >
            <Icon name="settings" size={16} className="shrink-0 text-muted-foreground" />
            <span>设置</span>
          </button>
        </div>
      ) : null}

      <nav className="safe-bottom flex shrink-0 items-center justify-around border-t border-border bg-card/90 px-1 backdrop-blur-md">
        {PRIMARY_MOBILE_TABS.map((d) => {
          const active = route === d.id;
          return (
            <button
              key={d.id}
              type="button"
              data-testid={`mobile-nav-${d.id}`}
              aria-label={d.label}
              onClick={() => {
                setMoreOpen(false);
                bump(d.id);
                onNavigate(d.id);
              }}
              className={cn(
                "flex h-14 min-w-0 flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium transition active:scale-95",
                active ? "text-primary" : "text-muted-foreground",
              )}
            >
              <NavGlyph
                icon={d.icon}
                size={20}
                playKey={playKeys[d.id] ?? 0}
                active={active}
                cutout={active && d.id === "chat" ? "auto" : undefined}
              />
              <span className="truncate">{d.label}</span>
            </button>
          );
        })}
        <button
          ref={triggerRef}
          type="button"
          data-testid="mobile-nav-more"
          aria-label="更多"
          aria-expanded={moreOpen}
          aria-haspopup="menu"
          onClick={() => setMoreOpen((v) => !v)}
          className={cn(
            "relative flex h-14 min-w-0 flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium transition active:scale-95",
            moreActive ? "text-primary" : "text-muted-foreground",
          )}
        >
          <Icon name="dotsH" size={20} strokeWidth={moreActive ? 2.2 : 1.8} />
          <span className="truncate">更多</span>
          {hasActiveChannel ? (
            <span className="absolute right-[24%] top-2.5 size-1.5 rounded-full bg-emerald-500" />
          ) : null}
        </button>
      </nav>
    </div>
  );
}
