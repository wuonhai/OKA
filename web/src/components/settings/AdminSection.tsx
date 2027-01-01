import React, { useEffect, useState } from "react";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { GlassSelect } from "../../design/Select.tsx";
import { authStore } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import {
  createManagedUser,
  deleteManagedUser,
  loadManagedUsers,
  resetManagedUserPassword,
  setManagedUserQuota,
  updateManagedUser,
} from "../../store/index.ts";
import type { AccountRole, AccountView } from "../../types/index.ts";

function formatAccountUsageLines(q: AccountView["quota"]) {
  const tokenLine = `Token：已用 ${q.tokenUsed} / ${q.unlimited ? "不限" : q.tokenLimit != null ? q.tokenLimit : "不限"}`;
  const spent = ((q.spentUsdMicros ?? 0) / 1_000_000).toFixed(4);
  const budgetStr =
    q.budgetUsdMicros != null
      ? `$${(q.budgetUsdMicros / 1_000_000).toFixed(2)}`
      : q.unlimited
        ? "不限"
        : "未设";
  const usdLine = `预算：已花 $${spent} / ${budgetStr}`;
  const hasBreakdown =
    q.inputTokensUsed != null || q.outputTokensUsed != null || q.cacheReadTokensUsed != null;
  const breakdownLine = hasBreakdown
    ? `输入 ${q.inputTokensUsed ?? 0} · 输出 ${q.outputTokensUsed ?? 0} · 缓存读取 ${q.cacheReadTokensUsed ?? 0}`
    : null;
  return { tokenLine, usdLine, breakdownLine };
}

export function AdminSection() {
  const auth = useStore(authStore);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<AccountRole>("user");
  const [tokenLimit, setTokenLimit] = useState("");
  const [budgetUsd, setBudgetUsd] = useState("");

  const [editingQuotaId, setEditingQuotaId] = useState<string | null>(null);
  const [editTokenLimit, setEditTokenLimit] = useState("");
  const [editBudgetUsd, setEditBudgetUsd] = useState("");
  const [editUnlimited, setEditUnlimited] = useState(false);
  const [savingQuota, setSavingQuota] = useState(false);
  const [resetTarget, setResetTarget] = useState<AccountView | null>(null);
  const [resetPasswordVal, setResetPasswordVal] = useState("");
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    void loadManagedUsers();
  }, []);

  const openQuotaEditor = (u: AccountView) => {
    setEditingQuotaId(u.id);
    setEditUnlimited(Boolean(u.quota?.unlimited));
    setEditTokenLimit(u.quota?.tokenLimit != null ? String(u.quota.tokenLimit) : "");
    setEditBudgetUsd(
      u.quota?.budgetUsdMicros != null ? String(Number((u.quota.budgetUsdMicros / 1_000_000).toFixed(4))) : "",
    );
  };

  return (
    <div className="flex flex-col gap-5">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!username.trim() || password.length < 8) return;
          const parsedTokens = tokenLimit.trim() ? Number(tokenLimit.trim()) : undefined;
          const parsedUsd = budgetUsd.trim() ? Number(budgetUsd.trim()) : undefined;
          const hasTokenLimit = parsedTokens !== undefined && Number.isFinite(parsedTokens) && parsedTokens >= 0;
          const hasBudgetUsd = parsedUsd !== undefined && Number.isFinite(parsedUsd) && parsedUsd >= 0;
          const ok = await createManagedUser({
            username: username.trim(),
            password,
            role,
            unlimited: !hasTokenLimit && !hasBudgetUsd,
            tokenLimit: hasTokenLimit ? Math.floor(parsedTokens!) : undefined,
            budgetUsd: hasBudgetUsd ? parsedUsd : undefined,
          });
          if (ok) {
            setUsername("");
            setPassword("");
            setTokenLimit("");
            setBudgetUsd("");
          }
        }}
        className="flex flex-col gap-2.5 rounded-2xl bg-[#ededee] p-4 dark:bg-muted"
      >
        <div className="text-sm font-semibold text-foreground">创建新账号</div>
        <div className="grid gap-2 sm:grid-cols-2">
          <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="用户名" className="h-9 rounded-xl bg-background px-3 text-xs outline-none" />
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="初始密码（≥8位）" className="h-9 rounded-xl bg-background px-3 text-xs outline-none" />
          <GlassSelect
            aria-label="账号角色"
            value={role}
            onChange={(v) => setRole(v as AccountRole)}
            options={[
              { value: "user", label: "user（普通用户）" },
              { value: "admin", label: "admin（管理员）" },
            ]}
            className="w-full"
          />
          <input value={tokenLimit} onChange={(e) => setTokenLimit(e.target.value)} placeholder="Token 限额（留空不限）" className="h-9 rounded-xl bg-background px-3 text-xs outline-none" />
          <input
            type="number"
            step="0.0001"
            min="0"
            value={budgetUsd}
            onChange={(e) => setBudgetUsd(e.target.value)}
            placeholder="月度预算 ($ USD，留空不限)"
            className="h-9 rounded-xl bg-background px-3 text-xs outline-none sm:col-span-2"
          />
        </div>
        <div>
          <Pill type="submit" primary label="创建账号" />
        </div>
      </form>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between px-1">
          <span className="text-xs font-semibold text-muted-foreground">账号列表（{auth.managedUsers.length}）</span>
          <Pill label="刷新" onClick={() => void loadManagedUsers()} />
        </div>

        {auth.managedUsers.map((u) => {
          const { tokenLine, usdLine, breakdownLine } = formatAccountUsageLines(u.quota);
          const isEditing = editingQuotaId === u.id;
          return (
            <div key={u.id} className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">{u.username}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{u.role}</span>
                    {!u.enabled ? <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] text-destructive">已禁用</span> : null}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground">{tokenLine} · {usdLine}</div>
                  {breakdownLine ? (
                    <div className="text-[11px] text-muted-foreground/80">{breakdownLine}</div>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {u.role !== "owner" ? (
                    <Pill
                      testId={`admin-quota-btn-${u.id}`}
                      label="调整额度"
                      onClick={() => (isEditing ? setEditingQuotaId(null) : openQuotaEditor(u))}
                    />
                  ) : null}
                  <Pill
                    label={u.enabled ? "禁用" : "启用"}
                    onClick={() => void updateManagedUser(u.id, { enabled: !u.enabled })}
                  />
                  <Pill
                    label="重置密码"
                    onClick={() => {
                      setResetTarget(u);
                      setResetPasswordVal("");
                      setResetError(null);
                    }}
                  />
                  <Pill danger label="删除" onClick={() => void deleteManagedUser(u.id)} />
                </div>
              </div>

              {isEditing ? (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setSavingQuota(true);
                    try {
                      const parsedTokens = editTokenLimit.trim() ? Number(editTokenLimit.trim()) : undefined;
                      const parsedUsd = editBudgetUsd.trim() ? Number(editBudgetUsd.trim()) : undefined;
                      const hasTokenLimit = parsedTokens !== undefined && Number.isFinite(parsedTokens) && parsedTokens >= 0;
                      const hasBudgetUsd = parsedUsd !== undefined && Number.isFinite(parsedUsd) && parsedUsd >= 0;
                      const payload = editUnlimited
                        ? { unlimited: true }
                        : {
                            unlimited: false,
                            ...(hasTokenLimit ? { tokenLimit: Math.floor(parsedTokens!) } : {}),
                            ...(hasBudgetUsd ? { budgetUsd: parsedUsd } : {}),
                          };
                      const ok = await setManagedUserQuota(u.id, payload);
                      if (ok) setEditingQuotaId(null);
                    } finally {
                      setSavingQuota(false);
                    }
                  }}
                  className="flex flex-col gap-2 rounded-xl bg-muted/70 p-3"
                >
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      data-testid="quota-token-limit-input"
                      type="number"
                      min="0"
                      disabled={editUnlimited}
                      value={editTokenLimit}
                      onChange={(e) => setEditTokenLimit(e.target.value)}
                      placeholder="Token 限额"
                      className="h-8 rounded-lg bg-background px-2.5 text-xs outline-none disabled:opacity-50"
                    />
                    <input
                      data-testid="quota-budget-usd-input"
                      type="number"
                      step="0.0001"
                      min="0"
                      disabled={editUnlimited}
                      value={editBudgetUsd}
                      onChange={(e) => setEditBudgetUsd(e.target.value)}
                      placeholder="月度预算 ($ USD)"
                      className="h-8 rounded-lg bg-background px-2.5 text-xs outline-none disabled:opacity-50"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
                      <input
                        data-testid="quota-unlimited-checkbox"
                        type="checkbox"
                        checked={editUnlimited}
                        onChange={(e) => setEditUnlimited(e.target.checked)}
                      />
                      <span>不限额度</span>
                    </label>
                    <div className="flex gap-1.5">
                      <Pill label="取消" onClick={() => setEditingQuotaId(null)} />
                      <Pill type="submit" primary disabled={savingQuota} label="保存" />
                    </div>
                  </div>
                </form>
              ) : null}
            </div>
          );
        })}
        {!auth.managedUsers.length ? (
          <p className="py-6 text-center text-xs text-muted-foreground">暂无可管理账号</p>
        ) : null}
      </div>

      {resetTarget ? (
        <ModalShell
          label={`重置 ${resetTarget.username} 密码`}
          onClose={() => setResetTarget(null)}
          className="max-w-[380px]"
        >
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">重置密码 · {resetTarget.username}</h3>
            <RoundButton icon="close" label="取消" onClick={() => setResetTarget(null)} />
          </div>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (resetPasswordVal.length < 8) {
                setResetError("新密码至少需要 8 位字符");
                return;
              }
              setResetting(true);
              setResetError(null);
              try {
                const ok = await resetManagedUserPassword(resetTarget.id, resetPasswordVal);
                if (ok) {
                  setResetTarget(null);
                  setResetPasswordVal("");
                }
              } finally {
                setResetting(false);
              }
            }}
            className="flex flex-col gap-3 p-5"
          >
            <input
              type="password"
              autoFocus
              value={resetPasswordVal}
              onChange={(e) => setResetPasswordVal(e.target.value)}
              placeholder="输入新密码（≥8位）"
              className="h-9 rounded-xl bg-muted px-3 text-xs text-foreground outline-none"
            />
            {resetError ? <p className="text-xs text-destructive">{resetError}</p> : null}
            <div className="flex justify-end gap-2">
              <Pill label="取消" onClick={() => setResetTarget(null)} />
              <Pill type="submit" primary disabled={resetting} label={resetting ? "提交中…" : "确认重置"} />
            </div>
          </form>
        </ModalShell>
      ) : null}
    </div>
  );
}
