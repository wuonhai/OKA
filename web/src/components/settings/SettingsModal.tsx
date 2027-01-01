import React, { useEffect } from "react";
import { ModalShell, RoundButton } from "../../design/controls.tsx";
import { Icon, type IconName } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { authStore, isAdminPanelVisible } from "../../store/authStore.ts";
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

const SECTIONS: Array<{ id: SettingsSectionId; label: string; icon: IconName }> = [
  { id: "appearance", label: "通用", icon: "settings" },
  { id: "models", label: "模型中心", icon: "cpu" },
  { id: "connectors", label: "连接器与市场", icon: "plug" },
  { id: "skills", label: "技能库", icon: "sparkles" },
  { id: "channels", label: "消息渠道", icon: "chat" },
  { id: "vault", label: "安全存储", icon: "lock" },
  { id: "memory", label: "透明记忆", icon: "brain" },
  { id: "sandbox", label: "沙箱与权限", icon: "shield" },
  { id: "triage", label: "事件路由策略", icon: "sliders" },
  { id: "usage", label: "用量与账单", icon: "table" },
  { id: "data", label: "数据与快照", icon: "archive" },
  { id: "admin", label: "账号管理", icon: "people" },
  { id: "help", label: "快捷键与帮助", icon: "bulb" },
];

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const ui = useStore(uiStore);
  const auth = useStore(authStore);
  const adminVisible = isAdminPanelVisible(auth);

  const visibleSections = SECTIONS.filter((s) => {
    if (s.id === "admin" && !adminVisible) return false;
    return true;
  });

  const active = ui.settingsSection;
  const setActive = (id: SettingsSectionId) => uiStore.setState({ settingsSection: id });

  useEffect(() => {
    if (!visibleSections.some((s) => s.id === active)) {
      setActive("appearance");
    }
  }, [active, adminVisible]);

  const title = visibleSections.find((s) => s.id === active)?.label ?? "设置";

  return (
    <ModalShell testId="settings-modal" label="设置" onClose={onClose} className="h-[86dvh] max-w-[920px]">
      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        {/* Clean bordered sidebar */}
        <aside className="flex shrink-0 flex-col border-b border-border bg-background/60 sm:w-[216px] sm:border-b-0 sm:border-r">
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-border/60 px-5">
            <span className="text-base font-semibold text-foreground">设置</span>
          </div>
          <nav
            data-testid="settings-nav"
            className="oka-thin-scroll flex min-h-0 flex-1 gap-1 overflow-x-auto px-3 py-2 sm:flex-col sm:overflow-y-auto"
          >
            {visibleSections.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setActive(s.id)}
                className={cn(
                  "flex h-9 shrink-0 cursor-pointer items-center gap-2.5 rounded-xl px-3 text-left text-xs font-medium transition",
                  active === s.id
                    ? "bg-[#ededee] text-foreground dark:bg-muted"
                    : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                )}
              >
                <Icon name={s.icon} size={15} />
                <span className="whitespace-nowrap">{s.label}</span>
              </button>
            ))}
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
          <div className="oka-thin-scroll min-h-0 flex-1 overflow-y-auto p-6">
            {active === "appearance" ? <GeneralSection onNavigateSection={setActive} onClose={onClose} /> : null}
            {active === "models" ? <ModelsSection /> : null}
            {active === "connectors" ? <ConnectorsSection /> : null}
            {active === "skills" ? <SkillsSection /> : null}
            {active === "channels" ? <ChannelsSection /> : null}
            {active === "vault" ? <VaultSection /> : null}
            {active === "memory" ? <MemorySection /> : null}
            {active === "sandbox" ? <SandboxSection /> : null}
            {active === "triage" ? <TriageSection /> : null}
            {active === "usage" ? <UsageSection /> : null}
            {active === "data" ? <DataSection /> : null}
            {active === "admin" && adminVisible ? <AdminSection /> : null}
            {active === "help" ? <HelpSection /> : null}
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
