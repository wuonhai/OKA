import React from "react";
import { Pill, SectionGroup, UsageMeter } from "../../design/controls.tsx";
import { GlassSelect } from "../../design/Select.tsx";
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
        <UsageMeter percent={cacheRatio} label="输入缓存命中率" />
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
          <div className="flex items-center justify-between gap-3 py-3">
            <span className="min-w-0 flex-1 text-sm text-foreground">字体缩放</span>
            <GlassSelect
              aria-label="字体缩放"
              value={ui.fontScale}
              onChange={(v) => applyAppearance(ui.theme, v as FontScaleChoice)}
              options={[
                { value: "0.9", label: "紧凑 (90%)" },
                { value: "1", label: "默认 (100%)" },
                { value: "1.1", label: "大 (110%)" },
                { value: "1.2", label: "超大 (120%)" },
              ]}
              className="w-[144px]"
            />
          </div>
        </SectionGroup>
      </div>
    </div>
  );
}
