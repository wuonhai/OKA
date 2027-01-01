import React, { useEffect, useRef, useState } from "react";
import { RailGlyph } from "../../design/RailGlyph.tsx";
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
  const [playKeys, setPlayKeys] = useState<Record<string, number>>({});
  const prevRouteRef = useRef<AppRoute>(route);

  const bump = (id: string) => {
    setPlayKeys((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
  };

  useEffect(() => {
    if (prevRouteRef.current !== route) {
      bump(route);
      prevRouteRef.current = route;
    }
  }, [route]);

  return (
    <nav className="safe-bottom flex shrink-0 items-center justify-around border-t border-border bg-card/90 px-2 backdrop-blur-md">
      {NAV_DESTINATIONS.map((d) => {
        const active = route === d.id;
        return (
          <button
            key={d.id}
            type="button"
            aria-label={d.label}
            onClick={() => {
              bump(d.id);
              onNavigate(d.id);
            }}
            className={cn(
              "flex h-14 flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium transition active:scale-95",
              active ? "text-primary" : "text-muted-foreground",
            )}
          >
            <RailGlyph
              icon={d.icon}
              size={20}
              playKey={playKeys[d.id] ?? 0}
              cutout={active && (d.id === "chat" || d.id === "goals") ? "auto" : undefined}
            />
            <span>{d.label}</span>
          </button>
        );
      })}
      <button
        type="button"
        aria-label="设置"
        onClick={() => {
          bump("settings");
          onOpenSettings();
        }}
        className="flex h-14 flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 py-1 text-[11px] font-medium text-muted-foreground transition active:scale-95"
      >
        <RailGlyph icon="menu" size={20} playKey={playKeys.settings ?? 0} />
        <span>设置</span>
      </button>
    </nav>
  );
}
