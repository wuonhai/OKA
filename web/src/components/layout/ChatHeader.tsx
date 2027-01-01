import React from "react";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";

export function ChatHeader({
  compact,
  showMenu,
  onToggleThreads,
}: {
  compact: boolean;
  showMenu: boolean;
  onToggleThreads: () => void;
}) {
  // Desktop users click the left SidebarRail "聊天" icon directly (no floating header button).
  if (!compact || !showMenu) return null;

  return (
    <header className="safe-top pointer-events-none fixed left-0 top-0 z-30 flex items-start p-2.5">
      <button
        type="button"
        aria-label="聊天列表"
        onClick={onToggleThreads}
        className={cn(
          "pointer-events-auto inline-flex size-9 cursor-pointer items-center justify-center rounded-full text-sm font-medium text-foreground transition hover:opacity-90 active:scale-95",
          GLASS_CLASS.quietPill,
        )}
      >
        <Icon name="menu" size={17} />
      </button>
    </header>
  );
}
