import React, { useEffect, useState } from "react";
import { ModalShell, RoundButton } from "../../design/controls.tsx";
import { Icon, type IconName } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { authStore, getSettingsVisibility } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { type SettingsSectionId, uiStore } from "../../store/uiStore.ts";
import { AdminSection } from "./AdminSection.tsx";
import { ChannelsSection } from "./ChannelsSection.tsx";
import { ConnectorsSection } from "./ConnectorsSection.tsx";
import { GeneralSection } from "./GeneralSection.tsx";
import { MemorySection } from "./MemorySection.tsx";
import { ModelsSection } from "./ModelsSection.tsx";
import { SandboxSection, TriageSection } from "./PolicySection.tsx";
import { SkillsSection } from "./SkillsSection.tsx";
import { DataSection, HelpSection, UsageSection } from "./UsageAndDataSections.tsx";
import { VaultSection } from "./VaultSection.tsx";

const SECTION_META: Record<SettingsSectionId, { label: string; icon: IconName }> = {
  appearance: { label: "通用", icon: "settings" },
  models: { label: "模型中心", icon: "cpu" },
  connectors: { label: "MCP 与连接器", icon: "plug" },
  skills: { label: "技能库", icon: "sparkles" },
  channels: { label: "消息渠道", icon: "chat" },
  vault: { label: "安全存储", icon: "lock" },
  memory: { label: "透明记忆", icon: "brain" },
  sandbox: { label: "沙箱与权限", icon: "shield" },
  triage: { label: "事件路由策略", icon: "sliders" },
  usage: { label: "用量与账单", icon: "table" },
  data: { label: "数据与快照", icon: "archive" },
  admin: { label: "账号管理", icon: "people" },
  help: { label: "快捷键与帮助", icon: "bulb" },
};

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const ui = useStore(uiStore);
  const auth = useStore(authStore);
  const vis = getSettingsVisibility(auth);
  const active = ui.settingsSection;
  const setActive = (id: SettingsSectionId) => uiStore.setState({ settingsSection: id });

  const activeInSystem = vis.system.includes(active);
  const [advancedOpen, setAdvancedOpen] = useState(activeInSystem);

  useEffect(() => {
    if (activeInSystem) setAdvancedOpen(true);
  }, [activeInSystem]);

  useEffect(() => {
    if (!vis.all.has(active)) {
      setActive("appearance");
    }
  }, [active, vis.tier]);

  const title = SECTION_META[active]?.label ?? "设置";

  const renderNavBtn = (id: SettingsSectionId) => {
    const meta = SECTION_META[id];
    return (
      <button
        key={id}
        type="button"
        data-testid={`settings-nav-${id}`}
        onClick={() => setActive(id)}
        className={cn(
          "flex h-9 shrink-0 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-left text-xs font-medium transition",
          active === id
            ? "bg-[#ededee] text-foreground dark:bg-muted"
            : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
        )}
      >
        <Icon name={meta.icon} size={15} className="shrink-0" />
        <span className="whitespace-nowrap">{meta.label}</span>
      </button>
    );
  };

  return (
    <ModalShell testId="settings-modal" label="设置" onClose={onClose} className="h-[86dvh] max-w-[960px]">
      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        {/* Role-stratified bordered sidebar */}
        <aside className="flex shrink-0 flex-col border-b border-border bg-background/60 sm:w-[220px] sm:border-b-0 sm:border-r">
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-border/60 px-5">
            <span className="text-base font-semibold text-foreground">设置</span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              {vis.tier === "local_byok"
                ? "本地"
                : vis.tier === "owner"
                  ? "所有者"
                  : vis.tier === "admin"
                    ? "管理员"
                    : "成员"}
            </span>
          </div>

          <nav
            data-testid="settings-nav"
            className="oka-thin-scroll flex min-h-0 flex-1 gap-1 overflow-x-auto px-3 py-2.5 sm:flex-col sm:overflow-y-auto"
          >
            {vis.primary.length ? (
              <div className="flex gap-1 sm:flex-col">
                <span className="hidden px-3 pb-0.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground/80 sm:block">
                  常用
                </span>
                {vis.primary.map(renderNavBtn)}
              </div>
            ) : null}

            {vis.admin.length ? (
              <div className="flex gap-1 sm:mt-2 sm:flex-col">
                <span className="hidden px-3 pb-0.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground/80 sm:block">
                  管理
                </span>
                {vis.admin.map(renderNavBtn)}
              </div>
            ) : null}

            {vis.system.length ? (
              vis.collapsibleSystem ? (
                <div className="flex gap-1 sm:mt-2 sm:flex-col">
                  <button
                    type="button"
                    data-testid="settings-advanced-toggle"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((v) => !v)}
                    className="hidden h-8 cursor-pointer items-center justify-between rounded-lg px-3 text-[11px] font-semibold text-muted-foreground transition hover:bg-muted/60 hover:text-foreground sm:flex"
                  >
                    <span>高级与系统</span>
                    <Icon
                      name="chevronRight"
                      size={12}
                      className={cn("transition-transform duration-150", advancedOpen && "rotate-90")}
                    />
                  </button>
                  <div className={cn("flex gap-1 sm:flex-col", !advancedOpen && "sm:hidden")}>
                    {vis.system.map(renderNavBtn)}
                  </div>
                </div>
              ) : (
                <div className="flex gap-1 sm:mt-2 sm:flex-col">
                  <span className="hidden px-3 pb-0.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground/80 sm:block">
                    系统
                  </span>
                  {vis.system.map(renderNavBtn)}
                </div>
              )
            ) : null}

            {vis.footer.length ? (
              <div className="flex gap-1 sm:mt-auto sm:flex-col sm:border-t sm:border-border/50 sm:pt-2">
                {vis.footer.map(renderNavBtn)}
              </div>
            ) : null}
          </nav>

          <div className="hidden shrink-0 border-t border-border/60 px-3 py-2.5 sm:block">
            <button
              type="button"
              onClick={onClose}
              className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-xl px-3 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="external" size={14} />
              <span>退出设置</span>
            </button>
          </div>
        </aside>

        {/* Active section content */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-border/60 px-6">
            <h2 className="text-base font-semibold text-foreground">{title}</h2>
            <RoundButton icon="close" label="关闭设置" onClick={onClose} elevated />
          </div>
          <div key={active} className="animate-panel-in oka-thin-scroll min-h-0 flex-1 overflow-y-auto p-6">
            {active === "appearance" ? <GeneralSection onNavigateSection={setActive} onClose={onClose} /> : null}
            {active === "models" && vis.all.has("models") ? <ModelsSection /> : null}
            {active === "connectors" ? <ConnectorsSection /> : null}
            {active === "skills" ? <SkillsSection /> : null}
            {active === "channels" ? <ChannelsSection /> : null}
            {active === "vault" && vis.all.has("vault") ? <VaultSection /> : null}
            {active === "memory" ? <MemorySection /> : null}
            {active === "sandbox" && vis.all.has("sandbox") ? <SandboxSection /> : null}
            {active === "triage" && vis.all.has("triage") ? <TriageSection /> : null}
            {active === "usage" ? <UsageSection /> : null}
            {active === "data" && vis.all.has("data") ? <DataSection /> : null}
            {active === "admin" && vis.all.has("admin") ? <AdminSection /> : null}
            {active === "help" ? <HelpSection /> : null}
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
