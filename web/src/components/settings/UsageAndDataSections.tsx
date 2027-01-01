import React, { useEffect, useState } from "react";
import { ModalShell, Pill, RoundButton, SectionGroup } from "../../design/controls.tsx";
import { formatTime } from "../../lib/utils.ts";
import { authStore } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { api, getConnectionVersion, syncChatSnapshot } from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast } from "../../store/uiStore.ts";
import { workspaceStore } from "../../store/workspaceStore.ts";

export function UsageSection() {
  const usage = useStore(settingsStore, (s) => s.usage);
  useEffect(() => {
    if (!authStore.getState().connected) return;
    const ver = getConnectionVersion();
    void api.usageReport().then((r) => {
      if (ver !== getConnectionVersion()) return;
      if (r.ok && r.data) settingsStore.setState({ usage: r.data });
    });
  }, []);
  return (
    <SectionGroup>
      <div className="flex justify-between py-3 text-sm"><span>输入 Token</span><span className="font-mono">{usage.totalInputTokens}</span></div>
      <div className="flex justify-between py-3 text-sm"><span>输出 Token</span><span className="font-mono">{usage.totalOutputTokens}</span></div>
      <div className="flex justify-between py-3 text-sm"><span>缓存读取 Token</span><span className="font-mono">{usage.totalCacheReadTokens}</span></div>
      <div className="flex justify-between py-3 text-sm"><span>预估费用</span><span className="font-mono">${usage.totalCostUsd.toFixed(4)}</span></div>
    </SectionGroup>
  );
}

export function DataSection() {
  const snapshots = useStore(workspaceStore, (s) => s.workspaceSnapshots);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    if (!authStore.getState().connected) return;
    const ver = getConnectionVersion();
    void api.listSnapshots().then((r) => {
      if (ver !== getConnectionVersion()) return;
      if (r.ok) workspaceStore.setState({ workspaceSnapshots: r.data ?? [] });
    });
  }, []);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Pill
          label="压缩当前会话"
          onClick={async () => {
            const r = await api.compactChat();
            showToast(r.ok ? "已完成上下文压缩" : r.error);
          }}
        />
        <Pill
          danger
          label="清空主聊天"
          onClick={() => setConfirmResetOpen(true)}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-xs font-semibold text-muted-foreground">写前快照</span>
        <SectionGroup>
          {snapshots.map((s) => (
            <div key={s.id} className="flex items-center justify-between gap-2 py-3 text-xs">
              <div>
                <div className="font-medium text-foreground">{s.label || s.id}</div>
                <div className="text-muted-foreground">
                  {formatTime(s.createdAt)}
                  {s.filesChanged != null ? ` · ${s.filesChanged} 个文件` : ""}
                </div>
              </div>
              <Pill
                label="恢复"
                onClick={async () => {
                  const r = await api.restoreSnapshot(s.id);
                  showToast(r.ok ? "已恢复快照" : r.error);
                }}
              />
            </div>
          ))}
          {!snapshots.length ? (
            <p className="py-5 text-center text-xs text-muted-foreground">暂无快照</p>
          ) : null}
        </SectionGroup>
      </div>

      {confirmResetOpen ? (
        <ModalShell
          label="确认清空主聊天"
          onClose={() => setConfirmResetOpen(false)}
          className="max-w-[360px]"
        >
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">清空主聊天</h3>
            <RoundButton icon="close" label="取消" onClick={() => setConfirmResetOpen(false)} />
          </div>
          <div className="flex flex-col gap-4 p-5 text-xs text-muted-foreground">
            <p>确定清空主聊天记录吗？此操作无法撤销。</p>
            <div className="flex justify-end gap-2">
              <Pill label="取消" onClick={() => setConfirmResetOpen(false)} />
              <Pill
                danger
                disabled={resetting}
                label={resetting ? "清空中…" : "确认清空"}
                onClick={async () => {
                  setResetting(true);
                  try {
                    const r = await api.resetChat();
                    if (r.ok) {
                      await syncChatSnapshot("main");
                      showToast("主聊天已重置");
                      setConfirmResetOpen(false);
                    } else {
                      showToast(r.error);
                    }
                  } finally {
                    setResetting(false);
                  }
                }}
              />
            </div>
          </div>
        </ModalShell>
      ) : null}
    </div>
  );
}

export function HelpSection() {
  const shortcuts = [
    ["切换聊天", "Ctrl + J"],
    ["全局搜索", "Ctrl + K"],
    ["新建旁聊", "Ctrl + Shift + O"],
    ["展开/收起会话栏", "Ctrl + B"],
    ["打开设置", "Ctrl + ,"],
    ["快捷键速查", "Ctrl + /"],
    ["收起最上层弹窗 / 菜单", "Esc"],
  ];
  return (
    <SectionGroup>
      {shortcuts.map(([label, key]) => (
        <div key={label} className="flex items-center justify-between py-2.5 text-sm">
          <span className="text-foreground">{label}</span>
          <kbd className="rounded bg-background px-2 py-0.5 font-mono text-xs text-muted-foreground">{key}</kbd>
        </div>
      ))}
    </SectionGroup>
  );
}
