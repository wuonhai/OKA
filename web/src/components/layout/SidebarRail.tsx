import React from "react";
import { Avatar } from "../../design/controls.tsx";
import { Icon, type IconName } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import type { AppRoute } from "../../store/uiStore.ts";

export const NAV_DESTINATIONS: Array<{ id: AppRoute | "search"; label: string; icon: IconName; shortcut?: string }> = [
  { id: "chat", label: "聊天", icon: "chat", shortcut: "Ctrl+J" },
  { id: "search", label: "搜索", icon: "search", shortcut: "Ctrl+K" },
  { id: "goals", label: "目标", icon: "goal" },
  { id: "library", label: "资源库", icon: "library" },
];

export function SidebarRail({
  route,
  chatVisible,
  avatarSrc,
  onNavigate,
  onOpenSettings,
}: {
  route: AppRoute;
  chatVisible: boolean;
  avatarSrc?: string;
  onNavigate: (id: AppRoute | "search") => void;
  onOpenSettings: () => void;
}) {
  return (
    <aside className="z-20 flex w-[76px] shrink-0 flex-col items-center justify-between border-r border-border bg-background py-3">
      <div className="flex h-12 items-center justify-center">
        {!chatVisible ? (
          <button
            type="button"
            aria-label="返回聊天"
            onClick={() => onNavigate("chat")}
            className="cursor-pointer rounded-full transition hover:opacity-90 active:scale-95"
          >
            <Avatar size={42} src={avatarSrc} />
          </button>
        ) : (
          <button
            type="button"
            aria-label="oka"
            onClick={() => onNavigate("chat")}
            className="cursor-pointer rounded-full transition hover:opacity-90 active:scale-95"
          >
            <Avatar size={38} src={avatarSrc} />
          </button>
        )}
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
              title={d.shortcut ? `${d.label} (${d.shortcut})` : d.label}
              onClick={() => onNavigate(d.id)}
              className={cn(
                "flex size-11 cursor-pointer items-center justify-center rounded-full transition active:scale-95",
                active
                  ? "bg-muted text-foreground shadow-xs"
                  : "text-muted-foreground hover:bg-muted/80 hover:text-foreground",
              )}
            >
              <Icon name={d.icon} size={21} filled={active && d.id === "goals"} />
            </button>
          );
        })}
      </nav>

      <div className="flex flex-col items-center gap-2">
        <button
          type="button"
          data-testid="rail-settings"
          aria-label="设置"
          title="设置 (Ctrl+,)"
          onClick={onOpenSettings}
          className="flex size-11 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition hover:bg-muted hover:text-foreground active:scale-95"
        >
          <Icon name="menu" size={20} />
        </button>
      </div>
    </aside>
  );
}
