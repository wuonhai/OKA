import React, { useEffect, useState } from "react";
import { ModalShell, Pill, RoundButton, Switch } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import {
  api,
  deleteConnector,
  installMarketConnector,
  loadMarketConnectors,
  toggleConnector,
  upsertConnector,
} from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast } from "../../store/uiStore.ts";
import type { MarketConnectorEntry } from "../../types/index.ts";

export function ConnectorsSection() {
  const settings = useStore(settingsStore);
  const [marketOpen, setMarketOpen] = useState(false);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [selected, setSelected] = useState<MarketConnectorEntry | null>(null);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [installing, setInstalling] = useState(false);

  // Manual HTTP connector form
  const [newId, setNewId] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newEndpoint, setNewEndpoint] = useState("");

  useEffect(() => {
    if (!marketOpen) return;
    const t = setTimeout(() => {
      void loadMarketConnectors({ q: q.trim() || undefined, category: category || undefined, limit: 80 });
    }, 150);
    return () => clearTimeout(t);
  }, [marketOpen, q, category]);

  const openInstall = (entry: MarketConnectorEntry) => {
    setSelected(entry);
    const defaults: Record<string, string> = {};
    for (const f of entry.installFields ?? []) {
      defaults[f.key] = f.defaultValue ?? "";
    }
    setFieldValues(defaults);
  };

  const confirmInstall = async () => {
    if (!selected) return;
    setInstalling(true);
    try {
      const res = await installMarketConnector({ id: selected.id, fields: fieldValues, enabled: true });
      if (res.ok) {
        showToast(res.message);
        setSelected(null);
        void loadMarketConnectors({ q: q.trim() || undefined, category: category || undefined, limit: 80 });
      } else {
        showToast(res.error);
      }
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">已安装连接器</h3>
          <p className="text-xs text-muted-foreground">统一走 /v1/connectors，支持 HTTP、MCP HTTP/Stdio 与市场一键安装</p>
        </div>
        <Pill primary icon="store" label="浏览连接器市场" onClick={() => setMarketOpen(true)} />
      </div>

      <div className="flex flex-col gap-2">
        {settings.connectors.map((c) => (
          <div key={c.id} className="flex items-center justify-between gap-3 rounded-2xl bg-[#ededee] px-4 py-3 dark:bg-muted">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold text-foreground">{c.title || c.id}</span>
                <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">{c.transport}</span>
                <span className={`text-[10px] ${c.connected ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}`}>
                  {c.connected ? "已连接" : "未连接"}
                </span>
              </div>
              <div className="truncate text-xs text-muted-foreground">{c.description || c.endpoint || c.id}</div>
            </div>
            <Switch label={c.title || c.id} checked={c.enabled} onChange={() => void toggleConnector(c.id)} />
            <Pill
              label="测试"
              onClick={async () => {
                const res = await api.testConnector(c.id);
                if (res.ok && res.data.ok !== false) {
                  showToast(res.data.message || "连接正常");
                } else {
                  showToast(!res.ok ? res.error : res.data.error || res.data.message || "连接测试失败");
                }
              }}
            />
            <Pill danger label="删除" onClick={() => void deleteConnector(c.id)} />
          </div>
        ))}
        {!settings.connectors.length ? (
          <p className="rounded-2xl border border-dashed border-border p-5 text-center text-xs text-muted-foreground">
            暂未安装连接器，可点击「浏览连接器市场」从 368+ 项中一键添加。
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2.5 rounded-2xl bg-[#ededee] p-4 dark:bg-muted">
        <div className="text-sm font-semibold text-foreground">手动添加 HTTP 连接器</div>
        <div className="grid gap-2 sm:grid-cols-2">
          <input value={newId} onChange={(e) => setNewId(e.target.value)} placeholder="ID（小写字母/连字符）" className="h-9 rounded-xl bg-background px-3 text-xs outline-none" />
          <input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="显示标题" className="h-9 rounded-xl bg-background px-3 text-xs outline-none" />
        </div>
        <div className="flex gap-2">
          <input value={newEndpoint} onChange={(e) => setNewEndpoint(e.target.value)} placeholder="Endpoint URL（如 https://api.example.com）" className="h-9 flex-1 rounded-xl bg-background px-3 text-xs outline-none" />
          <Pill
            primary
            label="保存"
            onClick={async () => {
              if (!newId.trim()) return;
              const ok = await upsertConnector({
                id: newId.trim(),
                title: newTitle.trim() || newId.trim(),
                description: "",
                transport: "http",
                endpoint: newEndpoint.trim() || undefined,
              });
              if (ok) {
                setNewId("");
                setNewTitle("");
                setNewEndpoint("");
                showToast("连接器已保存");
              }
            }}
          />
        </div>
      </div>

      {marketOpen ? (
        <ModalShell testId="market-modal" label="连接器市场" onClose={() => setMarketOpen(false)} className="h-[84dvh] max-w-[880px]">
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <div>
              <h2 className="text-base font-semibold text-foreground">连接器市场（共 {settings.marketTotal} 项）</h2>
              <p className="text-xs text-muted-foreground">搜索并一键安装，密钥自动加密写入 Vault</p>
            </div>
            <RoundButton icon="close" label="关闭市场" onClick={() => setMarketOpen(false)} />
          </div>

          <div className="flex flex-col gap-2.5 border-b border-border px-5 py-3">
            <div className="flex items-center gap-2 rounded-xl bg-muted px-3 py-1.5">
              <Icon name="search" size={15} className="text-muted-foreground" />
              <input
                data-testid="market-search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="搜索连接器名称、类别或关键词…"
                className="h-7 flex-1 bg-transparent text-sm text-foreground outline-none"
              />
            </div>
            <div className="oka-thin-scroll flex gap-1.5 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setCategory("")}
                className={cn(
                  "shrink-0 cursor-pointer rounded-full px-3 py-1 text-xs font-medium",
                  !category ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
                )}
              >
                全部
              </button>
              {settings.marketCategories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategory(cat)}
                  className={cn(
                    "shrink-0 cursor-pointer rounded-full px-3 py-1 text-xs font-medium",
                    category === cat ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
                  )}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>

          <div className="oka-thin-scroll min-h-0 flex-1 overflow-y-auto p-5">
            {settings.marketLoading ? (
              <p className="py-10 text-center text-xs text-muted-foreground">加载市场目录中…</p>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {settings.marketItems.map((entry) => (
                  <div key={entry.id} className="flex flex-col justify-between gap-2 rounded-2xl border border-border bg-background p-3.5">
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-foreground">{entry.title}</span>
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {entry.category}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{entry.description}</p>
                    </div>
                    <div className="flex items-center justify-between pt-1">
                      <span className="text-[10px] text-muted-foreground">{entry.transport} · {entry.authFlow}</span>
                      <Pill
                        testId={`market-install-btn-${entry.id}`}
                        primary={!entry.installed}
                        label={entry.installed ? "已安装" : "安装"}
                        onClick={() => openInstall(entry)}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </ModalShell>
      ) : null}

      {selected ? (
        <ModalShell label={`安装 ${selected.title}`} onClose={() => setSelected(null)} className="max-w-[460px]">
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">安装 {selected.title}</h3>
            <RoundButton icon="close" label="取消" onClick={() => setSelected(null)} />
          </div>
          <div className="oka-thin-scroll flex max-h-[60dvh] flex-col gap-3 overflow-y-auto p-5">
            <p className="text-xs text-muted-foreground">{selected.description}</p>
            {(selected.installFields ?? []).map((f) => (
              <label key={f.key} className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  {f.label}{f.required ? " *" : ""}
                </span>
                <input
                  type={f.fieldType === "secret" ? "password" : "text"}
                  placeholder={f.placeholder}
                  value={fieldValues[f.key] ?? ""}
                  onChange={(e) => setFieldValues((prev) => ({ ...prev, [f.key]: e.target.value }))}
                  className="h-9 rounded-xl bg-muted px-3 text-xs text-foreground outline-none ring-primary/40 focus:ring-2"
                />
                {f.description ? <span className="text-[10px] text-muted-foreground">{f.description}</span> : null}
              </label>
            ))}
          </div>
          <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
            <Pill label="取消" onClick={() => setSelected(null)} />
            <Pill testId="market-install-btn" primary label={installing ? "安装中…" : "确认安装"} disabled={installing} onClick={() => void confirmInstall()} />
          </div>
        </ModalShell>
      ) : null}
    </div>
  );
}
