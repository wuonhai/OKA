import React from "react";
import { GLASS_CLASS } from "../../design/glass.ts";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { DynamicIsland } from "../island/DynamicIsland.tsx";

export function ChatHeader({
  compact,
  showMenu,
  name,
  onToggleThreads,
  onOpenProfile,
  onOpenSettings,
  onOpenModels,
  onOpenGoals,
}: {
  compact: boolean;
  showMenu: boolean;
  name: string;
  onToggleThreads: () => void;
  onOpenProfile: () => void;
  onOpenSettings: () => void;
  onOpenModels: () => void;
  onOpenGoals: () => void;
}) {
  return (
    <header
      className={cn(
        "pointer-events-none fixed left-0 right-0 top-0 z-30 flex items-start justify-center md:absolute",
        compact ? "h-[68px]" : "h-[78px]",
      )}
    >
      <div className="pointer-events-none absolute inset-x-0 top-0 h-full bg-gradient-to-b from-background via-background/75 to-transparent" />
      <DynamicIsland
        compact={compact}
        name={name}
        onOpenProfile={onOpenProfile}
        onOpenSettings={onOpenSettings}
        onOpenModels={onOpenModels}
        onOpenGoals={onOpenGoals}
      />
      {showMenu ? (
        <button
          type="button"
          aria-label="聊天列表"
          onClick={onToggleThreads}
          className={cn(
            "pointer-events-auto absolute left-3 top-3 inline-flex cursor-pointer items-center gap-2 rounded-full text-sm font-medium text-foreground transition hover:opacity-90 active:scale-95",
            GLASS_CLASS.quietPill,
            compact ? "size-10 justify-center" : "h-9 px-3.5",
          )}
        >
          <Icon name="menu" size={18} />
          {!compact ? <span>聊天</span> : null}
        </button>
      ) : null}
    </header>
  );
}
