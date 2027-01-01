import React, { useEffect, useRef, useState } from "react";
import { Avatar } from "../../design/controls.tsx";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon, type IconName } from "../../design/icons.tsx";
import { RailGlyph } from "../../design/RailGlyph.tsx";
import { cn } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import type { AppRoute } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

export const NAV_DESTINATIONS: Array<{ id: AppRoute | "search"; label: string; icon: IconName; shortcut?: string }> = [
  { id: "chat", label: "聊天", icon: "chat", shortcut: "Ctrl+J" },
  { id: "search", label: "搜索", icon: "search", shortcut: "Ctrl+K" },
  { id: "plugins", label: "插件", icon: "plug" },
  { id: "schedules", label: "定时", icon: "calendar" },
  { id: "channels", label: "远程", icon: "radio" },
  { id: "library", label: "交付", icon: "library" },
];

const GLYPH_ICONS = new Set<IconName>(["chat", "search", "library", "goal", "menu"]);

export function NavGlyph({ icon, size = 21, playKey = 0, active = false, cutout }: { icon: IconName; size?: number; playKey?: number; active?: boolean; cutout?: string }) {
  if (GLYPH_ICONS.has(icon)) {
    return <RailGlyph icon={icon} size={size} playKey={playKey} cutout={cutout} />;
  }
  return <Icon name={icon} size={size - 1} strokeWidth={active ? 2.1 : 1.75} />;
}

export function SidebarRail({
  route,
  chatVisible,
  avatarSrc,
  onNavigate,
  onOpenSettings,
  onOpenProfile,
}: {
  route: AppRoute;
  chatVisible: boolean;
  avatarSrc?: string;
  onNavigate: (id: AppRoute | "search") => void;
  onOpenSettings: () => void;
  onOpenProfile: () => void;
}) {
  const [playKeys, setPlayKeys] = useState<Record<string, number>>({});
  const [hint, setHint] = useState<{ label: string; shortcut?: string; top: number } | null>(null);
  const prevRouteRef = useRef<AppRoute>(route);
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

  const showHint = (el: HTMLElement, label: string, shortcut?: string) => {
    const rect = el.getBoundingClientRect();
    setHint({ label, shortcut, top: Math.round(rect.top + rect.height / 2) });
  };

  return (
    <aside className="relative z-20 flex w-[76px] shrink-0 flex-col items-center justify-between border-r border-border bg-background py-3">
      <div className="flex h-12 items-center justify-center">
        <button
          type="button"
          data-testid="rail-profile-btn"
          aria-label="助手资料"
          title="助手资料"
          onMouseEnter={(e) => showHint(e.currentTarget, "助手资料")}
          onMouseLeave={() => setHint(null)}
          onFocus={(e) => showHint(e.currentTarget, "助手资料")}
          onBlur={() => setHint(null)}
          onClick={onOpenProfile}
          className="cursor-pointer rounded-full transition hover:opacity-90 active:scale-95"
        >
          <Avatar size={!chatVisible ? 42 : 38} src={avatarSrc} />
        </button>
      </div>

      <nav className="flex flex-col items-center gap-2.5">
        {NAV_DESTINATIONS.map((d) => {
          const active = route === d.id;
          return (
            <button
              key={d.id}
              type="button"
              data-testid={`rail-${d.id}`}
              aria-label={d.label}
              onMouseEnter={(e) => {
                bump(d.id);
                showHint(e.currentTarget, d.label, d.shortcut);
              }}
              onMouseLeave={() => setHint(null)}
              onFocus={(e) => showHint(e.currentTarget, d.label, d.shortcut)}
              onBlur={() => setHint(null)}
              onClick={() => {
                bump(d.id);
                onNavigate(d.id);
              }}
              className={cn(
                "relative flex size-11 cursor-pointer items-center justify-center rounded-full transition active:scale-95",
                active
                  ? "bg-muted text-foreground shadow-xs"
                  : "text-muted-foreground hover:bg-muted/80 hover:text-foreground",
              )}
            >
              <NavGlyph
                icon={d.icon}
                size={21}
                playKey={playKeys[d.id] ?? 0}
                active={active}
                cutout={active && (d.id === "chat" || d.id === "goals") ? "auto" : undefined}
              />
              {d.id === "channels" && hasActiveChannel ? (
                <span
                  data-testid="rail-channels-dot"
                  aria-label="已有远程通道在线"
                  className="absolute right-2 top-2 size-2 rounded-full bg-emerald-500 ring-2 ring-background"
                />
              ) : null}
            </button>
          );
        })}
      </nav>

      <div className="flex flex-col items-center gap-2">
        <button
          type="button"
          data-testid="rail-settings"
          aria-label="设置"
          onMouseEnter={(e) => {
            bump("settings");
            showHint(e.currentTarget, "设置", "Ctrl+,");
          }}
          onMouseLeave={() => setHint(null)}
          onFocus={(e) => showHint(e.currentTarget, "设置", "Ctrl+,")}
          onBlur={() => setHint(null)}
          onClick={() => {
            bump("settings");
            onOpenSettings();
          }}
          className="flex size-11 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition hover:bg-muted hover:text-foreground active:scale-95"
        >
          <RailGlyph icon="menu" size={20} playKey={playKeys.settings ?? 0} />
        </button>
      </div>

      {hint ? (
        <div
          role="tooltip"
          style={{ top: hint.top }}
          className={cn(
            "animate-pop-in pointer-events-none fixed left-[84px] z-50 flex -translate-y-1/2 items-center gap-2 whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-medium text-foreground",
            GLASS_CLASS.menu,
          )}
        >
          <span>{hint.label}</span>
          {hint.shortcut ? (
            <kbd className="rounded bg-black/8 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground dark:bg-white/12">
              {hint.shortcut}
            </kbd>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}
