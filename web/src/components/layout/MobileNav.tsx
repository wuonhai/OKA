import React from "react";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import type { AppRoute } from "../../store/uiStore.ts";
import { NAV_DESTINATIONS } from "./SidebarRail.tsx";

export function MobileBottomNav({
  route,
  onNavigate,
  onOpenSettings,
}: {
  route: AppRoute;
  onNavigate: (id: AppRoute | "search") => void;
  onOpenSettings: () => void;
}) {
  return (
    <nav className="flex h-14 shrink-0 items-center justify-around border-t border-border bg-card/90 px-2 backdrop-blur-md">
      {NAV_DESTINATIONS.map((d) => {
        const active = route === d.id;
        return (
          <button
            key={d.id}
            type="button"
            aria-label={d.label}
            onClick={() => onNavigate(d.id)}
            className={cn(
              "flex flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium transition active:scale-95",
              active ? "text-primary" : "text-muted-foreground",
            )}
          >
            <Icon name={d.icon} size={19} />
            <span>{d.label}</span>
          </button>
        );
      })}
      <button
        type="button"
        aria-label="设置"
        onClick={onOpenSettings}
        className="flex flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium text-muted-foreground transition active:scale-95"
      >
        <Icon name="settings" size={19} />
        <span>设置</span>
      </button>
    </nav>
  );
}
