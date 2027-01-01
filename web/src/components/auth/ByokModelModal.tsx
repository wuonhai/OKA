import React, { useMemo, useState } from "react";
import { BYOK_VENDOR_PRESETS, type ByokVendorPreset } from "../../api/byok.ts";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import {
  api as okaApi,
  discoverModels,
  testProviderConfig,
  updateRouting,
  upsertProvider,
} from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { closeByokModal, showToast } from "../../store/uiStore.ts";
import type { ModelOption, ModelProviderConfig } from "../../types/index.ts";

const PROTOCOLS = [
  { id: "openai-responses", label: "OpenAI Responses" },
  { id: "openai-completions", label: "OpenAI Completions" },
  { id: "anthropic-messages", label: "Anthropic Messages" },
] as const;

const JSON_IMPORT_PLACEHOLDER = `{
  "providers": [
    {
      "id": "deepseek",
      "name": "DeepSeek",
      "api": "openai-completions",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKey": "sk-...",
      "models": [{ "id": "deepseek-chat", "label": "DeepSeek Chat", "contextWindow": 128000 }]
    }
  ]
}`;

export function ByokModelModal({ initial }: { initial: ModelProviderConfig | null }) {
  const [sourceTab, setSourceTab] = useState<"presets" | "json" | "custom">(initial ? "custom" : "presets");
  const [jsonInput, setJsonInput] = useState("");

  const [id, setId] = useState(initial?.id ?? "openai");
  const [name, setName] = useState(initial?.name ?? "OpenAI");
  const [api, setApi] = useState(initial?.api ?? "openai-responses");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<ModelOption[]>(initial?.models ?? []);
  const [modelInput, setModelInput] = useState("");
  const [search, setSearch] = useState("");
  const [discovered, setDiscovered] = useState<ModelOption[]>([]);
  const [discoverNote, setDiscoverNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const applyPreset = (preset: ByokVendorPreset) => {
    setId(preset.id);
    setName(preset.name);
    setApi(preset.api);
    setBaseUrl(preset.baseUrl);
    setError(null);
    setDiscoverNote(null);
  };

  const addModel = (rawId: string) => {
    const clean = rawId.trim();
    if (!clean) return;
    if (models.some((m) => m.id === clean)) return;
    setModels((prev) => [...prev, { id: clean, label: clean, contextWindow: 128_000 }]);
    setModelInput("");
  };

  const toggleDiscovered = (opt: ModelOption) => {
    setModels((prev) =>
      prev.some((m) => m.id === opt.id) ? prev.filter((m) => m.id !== opt.id) : [...prev, opt],
    );
  };

  const filteredDiscovered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return discovered.slice(0, 80);
    return discovered.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)).slice(0, 80);
  }, [discovered, search]);

  const handleDiscover = async () => {
    setBusy(true);
    setDiscoverNote(null);
    setError(null);
    try {
      const res = await discoverModels({ api, baseUrl, apiKey: apiKey.trim() || undefined, providerId: initial?.id ?? id });
      if (!res.ok) {
        setDiscoverNote({ ok: false, text: res.error || "探索模型失败" });
      } else {
        setDiscovered(res.models);
        setDiscoverNote({ ok: true, text: `已探索到 ${res.models.length} 个模型${res.latencyMs ? ` (${res.latencyMs} ms)` : ""}` });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async () => {
    setBusy(true);
    setTestResult(null);
    setError(null);
    try {
      const res = await testProviderConfig({ id: initial?.id ?? id, api, baseUrl, apiKey: apiKey.trim() || undefined });
      setTestResult({
        ok: res.ok,
        text: res.ok ? res.message || `连接成功 (${res.latencyMs ?? 0} ms)` : res.error || "测试失败",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleJsonImport = async () => {
    const raw = jsonInput.trim();
    if (!raw) {
      setError("请粘贴供应商 JSON 配置");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await okaApi.importProviders({ raw });
      if (!res.ok) {
        setError(res.error || "JSON 导入失败");
        return;
      }
      const imported = res.data.imported ?? [];
      const errs = res.data.errors ?? [];
      if (imported.length === 0 && errs.length > 0) {
        setError(errs.join("；"));
        return;
      }
      const list = await okaApi.listProviders();
      if (list.ok && list.data) settingsStore.setState({ providers: list.data });
      showToast(
        errs.length > 0
          ? `已导入 ${imported.length} 个供应商（另有提示：${errs[0]}）`
          : `已导入 ${imported.length} 个供应商`,
      );
      closeByokModal();
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    if (!id.trim() || !baseUrl.trim()) {
      setError("请填写供应商 ID 与 Base URL");
      return;
    }
    const finalModels = models.length ? models : modelInput.trim() ? [{ id: modelInput.trim(), label: modelInput.trim(), contextWindow: 128_000 }] : [];
    if (!finalModels.length) {
      setError("请至少添加或探索选择一个模型");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await upsertProvider({
        id: id.trim(),
        name: name.trim() || id.trim(),
        api,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        enabled: true,
        models: finalModels,
      });
      if (!saved.ok) {
        setError(saved.error);
        return;
      }
      const prevRouting = settingsStore.getState().routing;
      await updateRouting({
        ...(prevRouting ?? {}),
        primary: { providerId: saved.provider.id, modelId: finalModels[0].id },
        planner: { providerId: saved.provider.id, modelId: finalModels[0].id },
      });
      closeByokModal();
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell testId="byok-modal" label="配置 BYOK 模型" onClose={closeByokModal} className="max-w-[580px]">
      <div className="flex items-center justify-between border-b border-border px-6 py-4">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {initial ? `编辑模型供应商 · ${initial.name}` : "添加模型供应商"}
          </h2>
          <p className="text-xs text-muted-foreground">支持主流预设、JSON 批量导入与自定义协议端点</p>
        </div>
        <RoundButton icon="close" label="关闭" onClick={closeByokModal} />
      </div>

      {/* Kimi Code AddProviderPage 3-tab source bar */}
      {!initial ? (
        <div className="flex gap-1 border-b border-border px-6 py-2">
          {([
            ["presets", "主流预设"],
            ["json", "JSON 导入"],
            ["custom", "自定义配置"],
          ] as const).map(([tabId, label]) => (
            <button
              key={tabId}
              type="button"
              data-testid={`byok-source-tab-${tabId}`}
              onClick={() => {
                setSourceTab(tabId);
                setError(null);
              }}
              className={cn(
                "cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition",
                sourceTab === tabId
                  ? "bg-foreground text-background"
                  : "bg-muted text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="oka-thin-scroll flex flex-1 flex-col gap-4 overflow-y-auto px-6 py-4">
        {sourceTab === "json" && !initial ? (
          <div className="flex flex-col gap-2">
            <span className="text-xs text-muted-foreground">粘贴包含供应商、端点、密钥与模型列表的 JSON 配置：</span>
            <textarea
              data-testid="byok-json-input"
              value={jsonInput}
              onChange={(e) => setJsonInput(e.target.value)}
              rows={11}
              placeholder={JSON_IMPORT_PLACEHOLDER}
              className="oka-thin-scroll rounded-xl border border-border bg-muted/60 p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-primary"
            />
          </div>
        ) : (
          <>
            {sourceTab === "presets" && !initial ? (
              <div className="flex flex-wrap gap-1.5">
                {BYOK_VENDOR_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => applyPreset(p)}
                    className={cn(
                      "cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition",
                      id === p.id ? "bg-foreground text-background" : "bg-muted text-foreground hover:bg-black/10 dark:hover:bg-white/12",
                    )}
                  >
                    {p.name}
                  </button>
                ))}
              </div>
            ) : null}

            {/* Protocol selector */}
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">协议类型</span>
              <div className="flex flex-wrap gap-2">
                {PROTOCOLS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    data-testid={`byok-protocol-${p.id}`}
                    onClick={() => setApi(p.id)}
                    className={cn(
                      "cursor-pointer rounded-xl border px-3 py-1.5 text-xs font-medium transition",
                      api === p.id
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border bg-background text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">供应商名称</span>
                <input
                  data-testid="byok-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：DeepSeek"
                  className="h-10 rounded-xl bg-muted px-3 text-sm text-foreground outline-none ring-primary/40 focus:ring-2"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">API Key{initial?.hasKey ? "（留空保留旧密钥）" : ""}</span>
                <input
                  data-testid="byok-api-key"
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={initial?.hasKey ? "••••••••" : "sk-..."}
                  className="h-10 rounded-xl bg-muted px-3 text-sm text-foreground outline-none ring-primary/40 focus:ring-2"
                />
              </label>
            </div>

            {sourceTab === "custom" || initial ? (
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">供应商 ID</span>
                <input
                  data-testid="byok-id"
                  disabled={Boolean(initial)}
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                  placeholder="例如：my-gateway"
                  className="h-10 rounded-xl bg-muted px-3 font-mono text-xs text-foreground outline-none ring-primary/40 focus:ring-2 disabled:opacity-60"
                />
              </label>
            ) : null}

            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">Base URL</span>
              <input
                data-testid="byok-base-url"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="h-10 rounded-xl bg-muted px-3 text-sm text-foreground outline-none ring-primary/40 focus:ring-2"
              />
            </label>

            {/* Model list + discover */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">模型列表（点击设为 ★ 主模型）</span>
                <Pill
                  testId="byok-discover-btn"
                  icon="search"
                  label={busy ? "探索中…" : "探索模型列表"}
                  disabled={busy || !baseUrl.trim()}
                  onClick={() => void handleDiscover()}
                />
              </div>

              <div className="flex gap-2">
                <input
                  data-testid="byok-model-id"
                  value={modelInput}
                  onChange={(e) => setModelInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addModel(modelInput); } }}
                  placeholder="手动输入模型 ID，如 gpt-4.1"
                  className="h-9 flex-1 rounded-xl bg-muted px-3 text-sm text-foreground outline-none ring-primary/40 focus:ring-2"
                />
                <Pill testId="byok-add-model-btn" label="添加" onClick={() => addModel(modelInput)} />
              </div>

              {discoverNote ? (
                <p
                  data-testid={discoverNote.ok ? "byok-discover-ok" : "byok-discover-error"}
                  className={cn("text-xs", discoverNote.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive")}
                >
                  {discoverNote.text}
                </p>
              ) : null}

              {models.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {models.map((m, idx) => (
                    <span
                      key={m.id}
                      className={cn(
                        "inline-flex items-center gap-0.5 rounded-full py-0.5 pl-2.5 pr-1 text-xs font-medium",
                        idx === 0 ? "bg-primary/15 text-primary ring-1 ring-primary/30" : "bg-muted text-foreground",
                      )}
                    >
                      <button
                        type="button"
                        title={idx === 0 ? "当前为主模型" : "点击设为主模型"}
                        onClick={() => {
                          if (idx === 0) return;
                          setModels((prev) => [m, ...prev.filter((x) => x.id !== m.id)]);
                        }}
                        className="cursor-pointer py-0.5 hover:opacity-80"
                      >
                        {idx === 0 ? "★ " : ""}
                        {m.id}
                      </button>
                      <button
                        type="button"
                        aria-label={`移除 ${m.id}`}
                        onClick={() => setModels((prev) => prev.filter((x) => x.id !== m.id))}
                        className="flex size-6 cursor-pointer items-center justify-center rounded-full hover:bg-black/10 hover:text-destructive dark:hover:bg-white/12"
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

              {discovered.length > 0 ? (
                <div className="flex flex-col gap-2 rounded-2xl border border-border bg-background p-3">
                  <input
                    data-testid="byok-model-search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="搜索已探索到的模型…"
                    className="h-8 rounded-lg bg-muted px-2.5 text-xs text-foreground outline-none"
                  />
                  <div className="oka-thin-scroll grid max-h-40 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
                    {filteredDiscovered.map((opt) => {
                      const picked = models.some((m) => m.id === opt.id);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => toggleDiscovered(opt)}
                          className={cn(
                            "flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition",
                            picked ? "bg-primary/12 font-medium text-primary" : "hover:bg-muted",
                          )}
                        >
                          <span className="truncate">{opt.id}</span>
                          {picked ? <Icon name="check" size={12} /> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            {testResult ? (
              <div
                data-testid="byok-test-result"
                className={cn(
                  "rounded-xl px-3 py-2 text-xs font-medium",
                  testResult.ok
                    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                    : "bg-destructive/10 text-destructive",
                )}
              >
                {testResult.text}
              </div>
            ) : null}
          </>
        )}

        {error ? (
          <div data-testid="byok-error" role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-border px-6 py-3.5">
        {sourceTab === "json" && !initial ? (
          <Pill
            testId="byok-json-import-btn"
            primary
            label={busy ? "导入中…" : "导入配置"}
            disabled={busy || !jsonInput.trim()}
            onClick={() => void handleJsonImport()}
          />
        ) : (
          <>
            <Pill testId="byok-test-btn" label="测试连接" disabled={busy} onClick={() => void handleTest()} />
            <Pill testId="byok-save-btn" primary label={busy ? "保存中…" : "保存并启用"} disabled={busy} onClick={() => void handleSave()} />
          </>
        )}
      </div>
    </ModalShell>
  );
}
