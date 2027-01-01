import React from "react";
import { Pill, SectionGroup } from "../../design/controls.tsx";
import { formatQuotaSummary } from "../../lib/utils.ts";
import { authStore, getAccountQuota, getAccountRole } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { logout } from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import {
  applyAppearance,
  type FontScaleChoice,
  type SettingsSectionId,
  type ThemeChoice,
  uiStore,
} from "../../store/uiStore.ts";

function roleLabel(role?: string | null) {
  if (role === "owner") return "所有者 (owner)";
  if (role === "admin") return "管理员 (admin)";
  if (role === "user") return "普通用户 (user)";
  return "本地";
}

export function GeneralSection({
  onNavigateSection,
  onClose,
}: {
  onNavigateSection: (s: SettingsSectionId) => void;
  onClose: () => void;
}) {
  const auth = useStore(authStore);
  const ui = useStore(uiStore);
  const settings = useStore(settingsStore);
  const quota = getAccountQuota(auth);
  const usage = settings.usage;
  const cacheRatio = Math.round(
    Math.min(1, usage.totalCacheReadTokens / Math.max(1, usage.totalInputTokens)) * 100,
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between gap-3 rounded-2xl bg-[#ededee] px-4 py-3.5 dark:bg-muted">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">
            {auth.authMode === "account"
              ? `${auth.authInfo?.username || "已登录账号"} · ${roleLabel(getAccountRole(auth))}`
              : auth.connected ? "本地 BYOK 模式" : "本机直连 BYOK 模式"}
          </div>
          <div className="text-xs text-muted-foreground">
            {auth.authMode === "account" ? formatQuotaSummary(quota) : "纯本机运行，密钥仅保存在本机"}
          </div>
        </div>
        {auth.authMode === "account" ? (
          !auth.isEmbed ? (
            <Pill label="退出登录" onClick={() => { onClose(); void logout(); }} />
          ) : null
        ) : (
          <div className="flex gap-1.5">
            <Pill label="模型中心" onClick={() => onNavigateSection("models")} />
            <Pill
              primary
              label="登录账号"
              onClick={() => {
                onClose();
                authStore.setState({ authScreenVisible: true, authError: null });
              }}
            />
          </div>
        )}
      </div>

      <button
        type="button"
        onClick={() => onNavigateSection("usage")}
        className="flex cursor-pointer flex-col gap-2 rounded-2xl bg-[#ededee] p-4 text-left transition hover:opacity-90 dark:bg-muted"
      >
        <div className="flex justify-between text-xs font-semibold text-foreground">
          <span>输入缓存命中率</span>
          <span className="text-muted-foreground">{cacheRatio}%</span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${cacheRatio}%` }} />
        </div>
        <span className="text-xs text-muted-foreground">已缓存 {usage.totalCacheReadTokens} tokens</span>
      </button>

      <div className="flex flex-col gap-2">
        <span className="px-1 text-xs font-semibold text-muted-foreground">外观</span>
        <SectionGroup>
          <div className="flex items-center justify-between py-3">
            <span className="text-sm text-foreground">主题外观</span>
            <div className="flex gap-1 rounded-full bg-background/80 p-0.5 text-xs">
              {([
                ["system", "跟随系统"],
                ["light", "浅色"],
                ["dark", "深色"],
              ] as Array<[ThemeChoice, string]>).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => applyAppearance(id, ui.fontScale)}
                  className={`cursor-pointer rounded-full px-2.5 py-1 font-medium transition ${
                    ui.theme === id ? "bg-foreground text-background" : "text-muted-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center justify-between py-3">
            <span className="text-sm text-foreground">字体缩放</span>
            <select
              value={ui.fontScale}
              onChange={(e) => applyAppearance(ui.theme, e.target.value as FontScaleChoice)}
              className="h-8 rounded-lg bg-background px-2 text-xs text-foreground outline-none"
            >
              <option value="0.9">紧凑 (90%)</option>
              <option value="1">默认 (100%)</option>
              <option value="1.1">大 (110%)</option>
              <option value="1.2">超大 (120%)</option>
            </select>
          </div>
        </SectionGroup>
      </div>
    </div>
  );
}
