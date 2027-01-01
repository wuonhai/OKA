import React, { useEffect, useState } from "react";
import { Pill, SectionGroup, Switch } from "../../design/controls.tsx";
import { GlassSelect } from "../../design/Select.tsx";
import { cn } from "../../lib/utils.ts";
import { authStore } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { api, updateSandbox, updateTriage } from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast } from "../../store/uiStore.ts";
import type { SandboxStatus, SandboxTestResult } from "../../types/index.ts";

const ENGINE_LABELS: Record<string, string> = {
  auto: "auto（自动推荐）",
  bwrap: "bwrap（Linux 隔离）",
  restricted: "restricted（受限沙箱）",
  restricted_job_object: "restricted_job_object（Windows 受限沙箱）",
  local: "local（本地工作区）",
};

export function SandboxSection() {
  const { sandbox } = useStore(settingsStore);
  const [status, setStatus] = useState<SandboxStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SandboxTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const loadStatus = async () => {
    if (!authStore.getState().connected) return;
    setStatusLoading(true);
    try {
      const res = await api.getSandboxStatus();
      if (res.ok && res.data) setStatus(res.data);
    } finally {
      setStatusLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const activeEngine =
    status?.effectiveBackend || status?.activeBackend || status?.engine || sandbox.backend || "auto";
  const secretIsolated =
    status?.envSanitized ?? status?.secretEnvRedacted ?? status?.secretEnvIsolated;

  return (
    <div className="flex flex-col gap-4">
      <div
        data-testid="sandbox-status-card"
        className="flex flex-col gap-3 rounded-2xl bg-[#ededee] p-4 dark:bg-muted"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-sm font-semibold text-foreground">沙箱运行状态</div>
            <div className="text-xs text-muted-foreground">
              {status?.summary || "实时探测宿主机隔离引擎、运行时与密钥脱敏状态"}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Pill label={statusLoading ? "刷新中…" : "刷新状态"} disabled={statusLoading} onClick={() => void loadStatus()} />
            <Pill
              primary
              testId="sandbox-self-test"
              label={testing ? "自检中…" : "运行沙箱自检"}
              disabled={testing}
              onClick={async () => {
                setTesting(true);
                setTestError(null);
                try {
                  const res = await api.runSandboxTest();
                  if (res.ok && res.data) {
                    setTestResult(res.data);
                    showToast(res.data.ok ? "沙箱自检通过" : "沙箱自检存在异常");
                  } else if (!res.ok) {
                    setTestError(res.error || "沙箱自检失败");
                  }
                } finally {
                  setTesting(false);
                }
              }}
            />
          </div>
        </div>

        {status ? (
          <div className="grid gap-2 text-xs sm:grid-cols-2">
            <div className="rounded-xl bg-background/80 px-3 py-2">
              <div className="text-muted-foreground">操作系统 / 架构</div>
              <div className="mt-0.5 font-mono font-medium text-foreground">{status.os} / {status.arch}</div>
            </div>
            <div className="rounded-xl bg-background/80 px-3 py-2">
              <div className="text-muted-foreground">当前生效引擎</div>
              <div className="mt-0.5 font-medium text-foreground">
                {ENGINE_LABELS[activeEngine] ?? activeEngine}
              </div>
            </div>
            <div className="rounded-xl bg-background/80 px-3 py-2">
              <div className="text-muted-foreground">Node.js 运行时</div>
              <div className="mt-0.5 font-medium text-foreground">
                {status.nodeAvailable
                  ? `已检测${status.nodeVersion ? `（${status.nodeVersion}）` : ""}`
                  : status.nodeAvailable === false
                    ? "未检测到"
                    : "未知"}
              </div>
            </div>
            <div className="rounded-xl bg-background/80 px-3 py-2">
              <div className="text-muted-foreground">Python 运行时</div>
              <div className="mt-0.5 font-medium text-foreground">
                {status.pythonAvailable
                  ? `已检测${status.pythonVersion ? `（${status.pythonVersion}）` : ""}`
                  : status.pythonAvailable === false
                    ? "未检测到"
                    : "未知"}
              </div>
            </div>
            {status.goAvailable !== undefined ? (
              <div className="rounded-xl bg-background/80 px-3 py-2 sm:col-span-2" title={status.goPath || undefined}>
                <div className="text-muted-foreground">Go 运行时</div>
                <div className="mt-0.5 font-medium text-foreground">
                  {status.goAvailable
                    ? `已检测${status.goVersion ? `（${status.goVersion}）` : ""}`
                    : "未检测到"}
                </div>
              </div>
            ) : null}
            <div className="rounded-xl bg-background/80 px-3 py-2 sm:col-span-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">环境变量密钥脱敏</span>
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-[11px] font-medium",
                    secretIsolated === false
                      ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                      : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                  )}
                >
                  {secretIsolated === false ? "未完全脱敏" : "已启用脱敏隔离"}
                </span>
              </div>
            </div>
            {status.networkIsolation ? (
              <div className="rounded-xl bg-background/80 px-3 py-2 sm:col-span-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">网络隔离</span>
                  <span className="font-mono font-medium text-foreground">{status.networkIsolation}</span>
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {statusLoading ? "正在探测沙箱运行状态…" : "暂无运行状态数据"}
          </p>
        )}

        {status?.bwrapHint ? (
          <div className="rounded-xl border border-amber-500/30 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-400/30 dark:bg-amber-950/60 dark:text-amber-200">
            {status.bwrapHint}
          </div>
        ) : null}

        {testError ? (
          <div role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {testError}
          </div>
        ) : null}

        {testResult ? (
          <div data-testid="sandbox-test-results" className="flex flex-col gap-2 rounded-xl bg-background/90 p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-foreground">
                自检结果：{testResult.ok ? "全部通过" : "存在未通过项"}
              </span>
              {testResult.durationMs != null ? (
                <span className="font-mono text-muted-foreground">总耗时 {testResult.durationMs} ms</span>
              ) : null}
            </div>
            <div className="flex flex-col gap-1.5">
              {(testResult.checks ?? []).map((chk, idx) => {
                const passed = chk.ok ?? chk.passed ?? false;
                const label = chk.name || chk.id || `check_${idx + 1}`;
                const detail = chk.detail || chk.message || "";
                return (
                  <div
                    key={`${label}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-medium text-foreground">{label}</span>
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[10px] font-medium",
                            passed
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : "bg-destructive/15 text-destructive",
                          )}
                        >
                          {passed ? "通过" : "失败"}
                        </span>
                      </div>
                      {detail ? <div className="mt-0.5 text-muted-foreground">{detail}</div> : null}
                    </div>
                    {chk.durationMs != null ? (
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{chk.durationMs} ms</span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      <SectionGroup>
        <div className="flex items-center justify-between gap-3 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm text-foreground">沙箱隔离引擎</div>
            <div className="text-xs text-muted-foreground">切换后自动同步最新运行状态</div>
          </div>
          <GlassSelect
            testId="sandbox-backend-select"
            aria-label="沙箱隔离引擎"
            value={sandbox.backend || "auto"}
            onChange={(backend) => {
              void updateSandbox({ ...sandbox, backend }).then(() => loadStatus());
            }}
            options={[
              { value: "auto", label: "auto（自动推荐）" },
              { value: "bwrap", label: "bwrap（Linux Bubblewrap）" },
              { value: "restricted", label: "restricted（受限沙箱）" },
              { value: "local", label: "local（本地工作区）" },
            ]}
            className="w-[210px]"
          />
        </div>
        <div className="flex items-center justify-between gap-3 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm text-foreground">审批模式</div>
            <div className="text-xs text-muted-foreground">默认 ask_unsafe，拦截高危写入与命令</div>
          </div>
          <GlassSelect
            aria-label="审批模式"
            value={sandbox.approvalMode}
            onChange={(approvalMode) => void updateSandbox({ ...sandbox, approvalMode })}
            options={[
              { value: "strict", label: "strict（严格全确认）" },
              { value: "ask_unsafe", label: "ask_unsafe（默认）" },
              { value: "auto_allow", label: "auto_allow（自动放行）" },
            ]}
            className="w-[186px]"
          />
        </div>
        <div className="flex items-center justify-between py-3">
          <div>
            <div className="text-sm text-foreground">禁止工具联网</div>
            <div className="text-xs text-muted-foreground">启用后阻止沙箱命令访问外部网络</div>
          </div>
          <Switch label="禁止工具联网" checked={sandbox.denyNetwork} onChange={(denyNetwork) => void updateSandbox({ ...sandbox, denyNetwork })} />
        </div>
        <div className="flex items-center justify-between py-3">
          <div>
            <div className="text-sm text-foreground">写前自动快照</div>
            <div className="text-xs text-muted-foreground">修改重要文件前保留可回滚快照</div>
          </div>
          <Switch
            label="写前自动快照"
            checked={sandbox.autoSnapshotBeforeWrite}
            onChange={(autoSnapshotBeforeWrite) => void updateSandbox({ ...sandbox, autoSnapshotBeforeWrite })}
          />
        </div>
      </SectionGroup>
    </div>
  );
}

export function TriageSection() {
  const { triage } = useStore(settingsStore);
  return (
    <SectionGroup>
      <div className="flex items-center justify-between py-3">
        <div>
          <div className="text-sm text-foreground">忽略助手自己的写入</div>
          <div className="text-xs text-muted-foreground">防止同一文件反复触发监听循环</div>
        </div>
        <Switch label="忽略助手自己的写入" checked={triage.dropSelfOrigin} onChange={(dropSelfOrigin) => void updateTriage({ ...triage, dropSelfOrigin })} />
      </div>
      <div className="flex items-center justify-between py-3">
        <div>
          <div className="text-sm text-foreground">继续原有对话</div>
          <div className="text-xs text-muted-foreground">将同一话题的后续事件路由回原会话</div>
        </div>
        <Switch
          label="继续原有对话"
          checked={triage.threadKeyPassthrough}
          onChange={(threadKeyPassthrough) => void updateTriage({ ...triage, threadKeyPassthrough })}
        />
      </div>
      <div className="flex items-center justify-between gap-3 py-3">
        <span className="min-w-0 flex-1 text-sm text-foreground">重复事件去重窗口</span>
        <GlassSelect
          aria-label="重复事件去重窗口"
          value={String(triage.dedupeWindowSec)}
          onChange={(v) => void updateTriage({ ...triage, dedupeWindowSec: Number(v) })}
          options={[
            { value: "0", label: "不合并" },
            { value: "30", label: "30 秒" },
            { value: "60", label: "1 分钟" },
            { value: "300", label: "5 分钟" },
          ]}
          className="w-[132px]"
        />
      </div>
    </SectionGroup>
  );
}
