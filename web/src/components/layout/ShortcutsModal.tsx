import React from "react";
import { ModalShell, RoundButton, SectionGroup } from "../../design/controls.tsx";

const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

const MOD = isMac ? "⌘" : "Ctrl";

const SHORTCUTS: Array<[string, string]> = [
  ["切换主聊天", `${MOD} + J`],
  ["全局搜索", `${MOD} + K`],
  ["新建旁聊", `${MOD} + Shift + O`],
  ["展开 / 收起会话栏", `${MOD} + B`],
  ["打开设置", `${MOD} + ,`],
  ["快捷键速查", `${MOD} + /`],
  ["关闭最上层弹窗 / 菜单", "Esc"],
];

export function ShortcutsModal({ onClose }: { onClose: () => void }) {
  return (
    <ModalShell testId="shortcuts-modal" label="键盘快捷键" onClose={onClose} className="max-w-[440px]">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <h2 className="text-sm font-semibold text-foreground">键盘快捷键</h2>
        <RoundButton icon="close" label="关闭快捷键" onClick={onClose} />
      </div>
      <div className="p-5">
        <SectionGroup>
          {SHORTCUTS.map(([label, keys]) => (
            <div key={label} className="flex items-center justify-between py-2.5 text-sm">
              <span className="text-foreground">{label}</span>
              <kbd className="rounded bg-background px-2 py-0.5 font-mono text-xs text-muted-foreground ring-1 ring-border">
                {keys}
              </kbd>
            </div>
          ))}
        </SectionGroup>
      </div>
    </ModalShell>
  );
}
