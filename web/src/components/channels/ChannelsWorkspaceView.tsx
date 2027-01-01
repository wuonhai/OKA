import React from "react";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import { syncChannels } from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";
import { ChannelsSection } from "../settings/ChannelsSection.tsx";

function channelLabel(id: string): string {
  const lower = id.toLowerCase();
  if (lower.includes("wechat") || lower.includes("wx")) return "微信";
  if (lower.includes("feishu") || lower.includes("lark")) return "飞书";
  return id;
}

export function ChannelsWorkspaceView() {
  const channels = useStore(settingsStore, (s) => s.channels);
  const liveChannels = useStore(workspaceStore, (s) => s.liveStatus?.activeChannels ?? null);

  const isExternalChannel = (raw: string) => raw.trim().toLowerCase() !== "web";
  const connectedFromSettings = channels.filter(
    (c) =>
      isExternalChannel(c.provider || c.id) &&
      (c.connected || c.status === "online" || c.status === "bound" || c.boundExternalId),
  );
  const activeNames = liveChannels
    ? liveChannels.filter(isExternalChannel).map(channelLabel)
    : connectedFromSettings.map((c) => channelLabel(c.provider || c.id));
  const uniqueActive = Array.from(new Set(activeNames));

  return (
    <div data-testid="channels-workspace-view" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/70 px-5 py-4 sm:px-7">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight text-foreground">远程通道</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            绑定微信与飞书后，审批通知与定时汇报将同步推送到手机端。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            data-testid="channels-live-status-bar"
            className={cn(
              "inline-flex min-h-8 items-center gap-2 rounded-full px-3 text-xs font-medium",
              uniqueActive.length > 0
                ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                : "bg-muted text-muted-foreground",
            )}
          >
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                uniqueActive.length > 0 ? "bg-emerald-500" : "bg-muted-foreground/50",
              )}
            />
            <span className="tabular-nums">
              {uniqueActive.length > 0
                ? `已在线 ${uniqueActive.length} 个通道：${uniqueActive.join(" · ")}`
                : "暂无在线通道"}
            </span>
          </div>
          <button
            type="button"
            aria-label="刷新通道状态"
            onClick={() => void syncChannels()}
            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-muted text-muted-foreground transition hover:text-foreground active:scale-95"
          >
            <Icon name="refresh" size={14} />
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-7">
        <div className="mx-auto max-w-3xl pb-8">
          <ChannelsSection />
        </div>
      </div>
    </div>
  );
}
