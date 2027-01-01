import React from "react";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";

export function ChatHeader({
  compact,
  showMenu,
  onToggleThreads,
  workbenchOpen = false,
  onToggleWorkbench,
}: {
  compact: boolean;
  showMenu: boolean;
  onToggleThreads: () => void;
  workbenchOpen?: boolean;
  onToggleWorkbench?: () => void;
}) {
  // Desktop users click the left SidebarRail "聊天" icon directly (no floating center pill or left "聊天" button).
  if (compact && showMenu) {
    return (
      <header className="safe-top pointer-events-none fixed left-0 top-0 z-30 flex h-14 w-full items-start bg-gradient-to-b from-background via-background/80 to-transparent p-2.5">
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

  if (!compact && onToggleWorkbench && !workbenchOpen) {
    return (
      <header className="safe-top pointer-events-none fixed right-3 top-3 z-30 flex items-start">
        <button
          type="button"
          data-testid="chat-header-workbench-btn"
          aria-label="打开工作台"
          title="打开工作台"
          onClick={onToggleWorkbench}
          className={cn(
            "pointer-events-auto inline-flex size-9 cursor-pointer items-center justify-center rounded-full text-foreground transition hover:opacity-90 active:scale-95",
            GLASS_CLASS.quietPill,
          )}
        >
          <Icon name="sidebar" size={16} />
        </button>
      </header>
    );
  }

  return null;
}
