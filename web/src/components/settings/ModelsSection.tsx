import React, { useMemo, useState } from "react";
import { Pill, SectionGroup, Switch } from "../../design/controls.tsx";
import { GlassSelect } from "../../design/Select.tsx";
import { formatQuotaSummary } from "../../lib/utils.ts";
import { authStore, getAccountQuota, isModelConfigLocked } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { deleteProvider, testProviderConfig, updateCompaction, updateRouting } from "../../store/index.ts";
import { getActiveModelRef, settingsStore } from "../../store/settingsStore.ts";
import { openByokModal, showToast } from "../../store/uiStore.ts";
import type { ThinkingLevelConfig, WebSearchMode } from "../../types/index.ts";

export function ModelsSection() {
  const auth = useStore(authStore);
  const settings = useStore(settingsStore);
  const locked = isModelConfigLocked(auth);
  const active = getActiveModelRef(settings);
  const quota = getAccountQuota(auth);
  const [testingId, setTestingId] = useState<string | null>(null);

  const modelChoices = useMemo(() => {
    const rows: Array<{ value: string; label: string }> = [
      { value: "", label: "跟随主模型" },
    ];
    for (const p of settings.providers) {
      for (const m of p.models) {
        rows.push({
          value: `${p.id}::${m.id}`,
          label: `${p.name} · ${m.id}`,
        });
      }
    }
    return rows;
  }, [settings.providers]);

  const executorValue = settings.routing?.executor
    ? `${settings.routing.executor.providerId}::${settings.routing.executor.modelId}`
    : "";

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
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-foreground">已配置模型供应商</h3>
          <p className="text-xs text-muted-foreground">支持预设、JSON 导入、探索模型、测试连接与角色路由</p>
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
                <Pill
                  disabled={testingId === p.id}
                  label={testingId === p.id ? "测试中…" : "测试连通性"}
                  onClick={async () => {
                    setTestingId(p.id);
                    try {
                      const res = await testProviderConfig({ id: p.id, api: p.api, baseUrl: p.baseUrl });
                      showToast(res.ok ? res.message || `连通正常 (${res.latencyMs ?? 0} ms)` : res.error || "连接失败");
                    } finally {
                      setTestingId(null);
                    }
                  }}
                />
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
                        isPrimary ? "bg-primary text-primary-foreground" : "bg-background text-foreground hover:opacity-80"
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
          <div className="flex items-center justify-between gap-3 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm text-foreground">执行模型（Executor）</div>
              <div className="text-xs text-muted-foreground">可选：工具执行与子步骤使用指定模型</div>
            </div>
            <GlassSelect
              testId="routing-executor-select"
              aria-label="执行模型"
              value={executorValue}
              onChange={(v) => {
                if (!v) {
                  void updateRouting({ ...(settings.routing ?? {}), executor: null });
                } else {
                  const [providerId, modelId] = v.split("::");
                  void updateRouting({ ...(settings.routing ?? {}), executor: { providerId, modelId } });
                }
              }}
              options={modelChoices}
              className="w-[210px]"
            />
          </div>
          <div className="flex items-center justify-between gap-3 py-3">
            <span className="min-w-0 flex-1 text-sm text-foreground">默认思考深度</span>
            <GlassSelect
              aria-label="默认思考深度"
              value={(settings.routing?.thinkingLevel ?? "high") as ThinkingLevelConfig}
              onChange={(thinkingLevel) =>
                void updateRouting({ ...(settings.routing ?? {}), thinkingLevel })
              }
              options={[
                { value: "off", label: "关闭" },
                { value: "minimal", label: "极低" },
                { value: "low", label: "低" },
                { value: "medium", label: "中" },
                { value: "high", label: "高" },
                { value: "max", label: "最大" },
              ]}
              className="w-[140px]"
            />
          </div>
          <div className="flex items-center justify-between gap-3 py-3">
            <span className="min-w-0 flex-1 text-sm text-foreground">联网搜索模式</span>
            <GlassSelect
              aria-label="联网搜索模式"
              value={(settings.routing?.webSearch ?? "auto") as WebSearchMode}
              onChange={(webSearch) =>
                void updateRouting({ ...(settings.routing ?? {}), webSearch })
              }
              options={[
                { value: "auto", label: "自动" },
                { value: "native", label: "原生联网" },
                { value: "tools_api", label: "Tools API" },
                { value: "off", label: "关闭" },
              ]}
              className="w-[140px]"
            />
          </div>
          <div className="flex items-center justify-between gap-3 py-3">
            <div className="min-w-0 flex-1">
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
