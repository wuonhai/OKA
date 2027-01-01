import React from "react";
import { Pill, SectionGroup, Switch } from "../../design/controls.tsx";
import { formatQuotaSummary } from "../../lib/utils.ts";
import { authStore, getAccountQuota, isModelConfigLocked } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { deleteProvider, updateCompaction, updateRouting } from "../../store/index.ts";
import { getActiveModelRef, settingsStore } from "../../store/settingsStore.ts";
import { openByokModal, showToast } from "../../store/uiStore.ts";
import type { ThinkingLevelConfig, WebSearchMode } from "../../types/index.ts";

export function ModelsSection() {
  const auth = useStore(authStore);
  const settings = useStore(settingsStore);
  const locked = isModelConfigLocked(auth);
  const active = getActiveModelRef(settings);
  const quota = getAccountQuota(auth);

  if (locked) {
    return (
      <div className="flex flex-col gap-4">
        <div className="rounded-2xl bg-[#ededee] p-4 dark:bg-muted">
          <div className="text-sm font-semibold text-foreground">
            模型由云端管理员统一托管，普通账号不可自行修改
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            当前默认模型：{active?.modelId || "云端分配"}
          </p>
        </div>
        {quota ? (
          <div className="rounded-2xl border border-border bg-card p-4">
            <div className="text-xs font-medium text-muted-foreground">账号剩余额度</div>
            <div className="mt-1 text-base font-semibold text-foreground">{formatQuotaSummary(quota)}</div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">已配置模型供应商</h3>
          <p className="text-xs text-muted-foreground">支持随时添加、探索、测试连接、切换主模型或删除</p>
        </div>
        <Pill testId="open-byok-modal" primary icon="plus" label="添加供应商" onClick={() => openByokModal(null)} />
      </div>

      <div className="flex flex-col gap-2.5">
        {settings.providers.map((p) => (
          <div key={p.id} className="rounded-2xl bg-[#ededee] p-4 dark:bg-muted">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-semibold text-foreground">{p.name}</span>
                  <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {p.api}
                  </span>
                </div>
                <div className="truncate text-xs text-muted-foreground">{p.baseUrl}</div>
              </div>
              <div className="flex shrink-0 gap-1.5">
                <Pill label="编辑" onClick={() => openByokModal(p)} />
                <Pill danger label="删除" onClick={() => void deleteProvider(p.id)} />
              </div>
            </div>
            {p.models.length ? (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {p.models.map((m) => {
                  const isPrimary = active?.provider.id === p.id && active?.modelId === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={async () => {
                        const r = await updateRouting({
                          ...(settings.routing ?? {}),
                          primary: { providerId: p.id, modelId: m.id },
                          planner: { providerId: p.id, modelId: m.id },
                        });
                        if (r.ok) showToast(`已设主模型为 ${m.id}`);
                      }}
                      className={`cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium transition ${
                        isPrimary ? "bg-primary text-white" : "bg-background text-foreground hover:opacity-80"
                      }`}
                    >
                      {isPrimary ? "★ " : ""}{m.id}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ))}
        {!settings.providers.length ? (
          <div className="rounded-2xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            尚未配置模型供应商，点击右上角「添加供应商」开始配置。
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        <span className="px-1 text-xs font-semibold text-muted-foreground">推理与检索默认策略</span>
        <SectionGroup>
          <div className="flex items-center justify-between py-3">
            <span className="text-sm text-foreground">默认思考深度</span>
            <select
              value={settings.routing?.thinkingLevel ?? "high"}
              onChange={(e) =>
                void updateRouting({
                  ...(settings.routing ?? {}),
                  thinkingLevel: e.target.value as ThinkingLevelConfig,
                })
              }
              className="h-8 rounded-lg bg-background px-2 text-xs text-foreground outline-none"
            >
              <option value="off">关闭</option>
              <option value="minimal">极低</option>
              <option value="low">低</option>
              <option value="medium">中</option>
              <option value="high">高</option>
              <option value="max">最大</option>
            </select>
          </div>
          <div className="flex items-center justify-between py-3">
            <span className="text-sm text-foreground">联网搜索模式</span>
            <select
              value={settings.routing?.webSearch ?? "auto"}
              onChange={(e) =>
                void updateRouting({
                  ...(settings.routing ?? {}),
                  webSearch: e.target.value as WebSearchMode,
                })
              }
              className="h-8 rounded-lg bg-background px-2 text-xs text-foreground outline-none"
            >
              <option value="auto">自动</option>
              <option value="native">原生联网</option>
              <option value="tools_api">Tools API</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div className="flex items-center justify-between py-3">
            <div>
              <div className="text-sm text-foreground">自动上下文压缩</div>
              <div className="text-xs text-muted-foreground">
                长对话接近窗口阈值时自动总结旧消息（当前 {(settings.compaction.autoCompactPercent ?? 0) > 0 ? `${settings.compaction.autoCompactPercent}%` : "已关闭"}）
              </div>
            </div>
            <Switch
              label="自动上下文压缩"
              checked={(settings.compaction.autoCompactPercent ?? 0) > 0}
              onChange={(next) =>
                void updateCompaction({
                  autoCompactPercent: next ? 80 : 0,
                  keepRecentTurns: settings.compaction.keepRecentTurns || 10,
                })
              }
            />
          </div>
        </SectionGroup>
      </div>
    </div>
  );
}
