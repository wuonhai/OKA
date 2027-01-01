import React, { useEffect, useMemo, useState } from "react";
import { ModalShell, Pill, RoundButton, Switch } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { GlassSelect } from "../../design/Select.tsx";
import { cn } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import {
  api,
  deleteConnector,
  installMarketConnector,
  loadMarketConnectors,
  prefillAndFocusChat,
  refreshConnectors,
  toggleConnector,
  upsertConnector,
} from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast } from "../../store/uiStore.ts";
import type {
  ConnectorToolMeta,
  ConnectorTransport,
  ConnectorView,
  MarketConnectorEntry,
  ParsedMCPServer,
  PermissionAction,
} from "../../types/index.ts";

const READ_POLICY_OPTIONS: Array<{ value: PermissionAction; label: string }> = [
  { value: "allow", label: "自动放行（默认）" },
  { value: "ask", label: "首次确认" },
  { value: "deny", label: "禁止" },
];

const WRITE_POLICY_OPTIONS: Array<{ value: PermissionAction; label: string }> = [
  { value: "ask", label: "首次确认（推荐）" },
  { value: "allow", label: "自动放行" },
  { value: "deny", label: "禁止" },
];

const METHOD_POLICY_OPTIONS: Array<{ value: PermissionAction; label: string }> = [
  { value: "allow", label: "自动放行 (allow)" },
  { value: "ask", label: "询问确认 (ask)" },
  { value: "deny", label: "禁止 (deny)" },
];

const POLICY_HINT =
  "读写分类由 MCP 服务器工具声明（readOnlyHint / destructiveHint）自动识别；首次确认后可选择本会话放行。";

const MCP_CONFIG_PLACEHOLDER = `{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "ghp_..." }
    },
    "docs": {
      "url": "https://example.com/mcp"
    }
  }
}`;

function shortPolicyLabel(action: PermissionAction | undefined, fallback: PermissionAction): string {
  const eff = action ?? fallback;
  if (eff === "allow") return "放行";
  if (eff === "deny") return "禁止";
  return "确认";
}

function transportBadgeLabel(transport: ConnectorTransport): string {
  if (transport === "mcp_http") return "MCP HTTP";
  if (transport === "mcp_stdio") return "Stdio";
  if (transport === "cli_helper") return "CLI";
  return "HTTP";
}

function normalizeProbedToolName(t: string | { name: string; description?: string }): string {
  return typeof t === "string" ? t : t.name;
}

function ReadWritePolicyPicker({
  idPrefix,
  readPolicy,
  writePolicy,
  onReadChange,
  onWriteChange,
}: {
  idPrefix: string;
  readPolicy: PermissionAction;
  writePolicy: PermissionAction;
  onReadChange: (v: PermissionAction) => void;
  onWriteChange: (v: PermissionAction) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-background/80 p-3">
      <div className="grid gap-2.5 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-[11px] font-semibold text-foreground">MCP 读工具权限</span>
          <GlassSelect
            testId={`${idPrefix}-read-policy`}
            aria-label="MCP 读工具权限"
            value={readPolicy}
            onChange={onReadChange}
            options={READ_POLICY_OPTIONS}
            className="w-full bg-muted"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-[11px] font-semibold text-foreground">MCP 写工具权限</span>
          <GlassSelect
            testId={`${idPrefix}-write-policy`}
            aria-label="MCP 写工具权限"
            value={writePolicy}
            onChange={onWriteChange}
            options={WRITE_POLICY_OPTIONS}
            className="w-full bg-muted"
          />
        </div>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">{POLICY_HINT}</p>
    </div>
  );
}

function ToolMetaChips({ tools }: { tools: ConnectorToolMeta[] }) {
  if (!tools.length) return null;
  return (
    <div data-testid="connector-discovered-tools" className="flex flex-wrap gap-1.5">
      {tools.map((t) => {
        const isWrite = t.access === "write";
        return (
          <span
            key={t.name}
            title={t.description || t.name}
            className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background px-2 py-0.5 text-[11px] text-foreground"
          >
            <span className="font-mono">{t.name}</span>
            <span
              className={cn(
                "rounded px-1 py-0 text-[10px] font-semibold",
                isWrite
                  ? "bg-amber-500/18 text-amber-800 dark:text-amber-300"
                  : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
              )}
            >
              {isWrite ? "写" : "读"}
            </span>
            {t.destructiveHint ? (
              <span className="rounded bg-destructive/15 px-1 py-0 text-[10px] font-semibold text-destructive">
                高危
              </span>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}

function McpImportModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<"paste" | "quick">("paste");
  const [rawConfig, setRawConfig] = useState("");
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parsed, setParsed] = useState<ParsedMCPServer[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [pasteReadPolicy, setPasteReadPolicy] = useState<PermissionAction>("allow");
  const [pasteWritePolicy, setPasteWritePolicy] = useState<PermissionAction>("ask");
  const [overwrite, setOverwrite] = useState(false);
  const [importing, setImporting] = useState(false);

  // Quick 3-field form
  const [qName, setQName] = useState("");
  const [qTarget, setQTarget] = useState("");
  const [qApiKey, setQApiKey] = useState("");
  const [qReadPolicy, setQReadPolicy] = useState<PermissionAction>("allow");
  const [qWritePolicy, setQWritePolicy] = useState<PermissionAction>("ask");

  useEffect(() => {
    if (tab !== "paste") return;
    const text = rawConfig.trim();
    if (!text) {
      setParsed([]);
      setParseError(null);
      setSelectedIds(new Set());
      return;
    }
    const timer = setTimeout(() => {
      setParsing(true);
      setParseError(null);
      void api
        .parseMCP({ raw: text })
        .then((res) => {
          if (!res.ok) {
            setParsed([]);
            setSelectedIds(new Set());
            setParseError(res.error || "解析 MCP 配置失败");
            return;
          }
          const items = res.data.servers ?? [];
          const errs = res.data.errors ?? [];
          if (errs.length > 0 && items.length === 0) {
            setParsed([]);
            setSelectedIds(new Set());
            setParseError(errs.join("；"));
            return;
          }
          setParsed(items);
          setSelectedIds(new Set(items.map((s) => s.id)));
          setParseError(errs.length > 0 ? errs.join("；") : null);
        })
        .finally(() => setParsing(false));
    }, 300);
    return () => clearTimeout(timer);
  }, [rawConfig, tab]);

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleImportParsed = async () => {
    const chosen = Array.from(selectedIds);
    if (!chosen.length || !rawConfig.trim()) return;
    setImporting(true);
    try {
      const res = await api.importMCP({
        raw: rawConfig.trim(),
        selectedIds: chosen,
        overwrite,
        readPolicy: pasteReadPolicy,
        writePolicy: pasteWritePolicy,
      });
      if (!res.ok) {
        showToast(res.error || "导入 MCP 失败");
        return;
      }
      const importedCount = res.data.imported?.length ?? 0;
      const errs = res.data.errors ?? [];
      if (importedCount === 0 && errs.length > 0) {
        setParseError(errs.join("；"));
        return;
      }
      await refreshConnectors();
      showToast(
        errs.length > 0
          ? `已导入 ${importedCount} 个 MCP（另有提示：${errs[0]}）`
          : `已导入 ${importedCount} 个 MCP`,
      );
      onClose();
    } finally {
      setImporting(false);
    }
  };

  const handleQuickSave = async () => {
    const target = qTarget.trim();
    const label = qName.trim();
    if (!target || !label) {
      showToast("请填写名称和 URL 或启动命令");
      return;
    }
    const isUrl = /^https?:\/\//i.test(target);
    const slug = label
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || `mcp-${Date.now()}`;
    setImporting(true);
    try {
      const ok = await upsertConnector({
        id: slug,
        title: label,
        description: "",
        transport: isUrl ? "mcp_http" : "mcp_stdio",
        endpoint: isUrl ? target : undefined,
        command: isUrl ? undefined : target,
        apiKey: qApiKey.trim() || undefined,
        readPolicy: qReadPolicy,
        writePolicy: qWritePolicy,
        enabled: true,
      });
      if (ok) {
        showToast("MCP 连接器已添加");
        onClose();
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <ModalShell testId="mcp-import-modal" label="导入 MCP" onClose={onClose} className="max-w-[660px]">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">导入 MCP</h3>
          <p className="text-xs text-muted-foreground">粘贴 mcpServers JSON / 裸 URL / npx 命令自动识别，或使用快速表单</p>
        </div>
        <RoundButton icon="close" label="关闭" onClick={onClose} />
      </div>

      <div className="flex gap-1 border-b border-border px-5 py-2">
        {([
          ["paste", "粘贴 MCP 配置（推荐）"],
          ["quick", "快速表单"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            data-testid={`mcp-import-tab-${id}`}
            onClick={() => setTab(id)}
            className={cn(
              "cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition",
              tab === id ? "bg-foreground text-background" : "bg-muted text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="oka-thin-scroll flex max-h-[62dvh] flex-col gap-3 overflow-y-auto p-5">
        {tab === "paste" ? (
          <>
            <textarea
              data-testid="mcp-paste-input"
              value={rawConfig}
              onChange={(e) => setRawConfig(e.target.value)}
              rows={7}
              placeholder={MCP_CONFIG_PLACEHOLDER}
              className="oka-thin-scroll rounded-xl border border-border bg-muted/60 p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-primary"
            />
            {parsing ? <p className="text-xs text-muted-foreground">正在识别配置…</p> : null}
            {parseError ? (
              <div role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {parseError}
              </div>
            ) : null}

            {parsed.length ? (
              <div data-testid="mcp-parsed-list" className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-muted-foreground">
                    已识别 {parsed.length} 个服务器
                  </span>
                  {parsed.some((s) => s.conflict) ? (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
                      <input
                        type="checkbox"
                        checked={overwrite}
                        onChange={(e) => setOverwrite(e.target.checked)}
                        className="size-3.5 accent-primary"
                      />
                      <span>覆盖同名已有连接器</span>
                    </label>
                  ) : null}
                </div>
                {parsed.map((srv) => {
                  const checked = selectedIds.has(srv.id);
                  return (
                    <div
                      key={srv.id}
                      className={cn(
                        "flex flex-col gap-1.5 rounded-2xl border p-3 transition",
                        checked ? "border-primary/50 bg-primary/4" : "border-border bg-background",
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSelected(srv.id)}
                          aria-label={`选择 ${srv.title || srv.id}`}
                          className="size-4 cursor-pointer accent-primary"
                        />
                        <span className="text-sm font-semibold text-foreground">{srv.title || srv.id}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {transportBadgeLabel(srv.transport)}
                        </span>
                        {srv.hasSecret ? (
                          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                            含密钥
                          </span>
                        ) : null}
                        {srv.conflict ? (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                            已存在同名连接器
                          </span>
                        ) : null}
                      </div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {srv.summary || srv.endpoint || [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ")}
                      </div>
                      {srv.maskedEnvKeys?.length ? (
                        <div className="flex flex-wrap gap-1">
                          {srv.maskedEnvKeys.map((k) => (
                            <span key={k} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {k}=•••
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                <ReadWritePolicyPicker
                  idPrefix="mcp-paste"
                  readPolicy={pasteReadPolicy}
                  writePolicy={pasteWritePolicy}
                  onReadChange={setPasteReadPolicy}
                  onWriteChange={setPasteWritePolicy}
                />
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">名称</span>
              <input
                data-testid="mcp-quick-name"
                value={qName}
                onChange={(e) => setQName(e.target.value)}
                placeholder="例如：GitHub MCP"
                className="h-9 rounded-xl bg-muted px-3 text-xs text-foreground outline-none"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">URL 或启动命令</span>
              <input
                data-testid="mcp-quick-target"
                value={qTarget}
                onChange={(e) => setQTarget(e.target.value)}
                placeholder="https://example.com/mcp 或 npx -y @modelcontextprotocol/server-fs"
                className="h-9 rounded-xl bg-muted px-3 font-mono text-xs text-foreground outline-none"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">API Key（可选，加密写入安全存储）</span>
              <input
                data-testid="mcp-quick-apikey"
                type="password"
                value={qApiKey}
                onChange={(e) => setQApiKey(e.target.value)}
                placeholder="留空表示无需密钥"
                className="h-9 rounded-xl bg-muted px-3 text-xs text-foreground outline-none"
              />
            </label>
            <ReadWritePolicyPicker
              idPrefix="mcp-quick"
              readPolicy={qReadPolicy}
              writePolicy={qWritePolicy}
              onReadChange={setQReadPolicy}
              onWriteChange={setQWritePolicy}
            />
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Pill label="取消" onClick={onClose} />
        {tab === "paste" ? (
          <Pill
            testId="mcp-import-confirm-btn"
            primary
            disabled={importing || selectedIds.size === 0}
            label={importing ? "导入中…" : `导入选中项 (${selectedIds.size})`}
            onClick={() => void handleImportParsed()}
          />
        ) : (
          <Pill
            testId="mcp-quick-save-btn"
            primary
            disabled={importing || !qName.trim() || !qTarget.trim()}
            label={importing ? "保存中…" : "保存连接器"}
            onClick={() => void handleQuickSave()}
          />
        )}
      </div>
    </ModalShell>
  );
}

export function ConnectorsSection() {
  const settings = useStore(settingsStore);
  const [searchQ, setSearchQ] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [marketOpen, setMarketOpen] = useState(false);
  const [marketTab, setMarketTab] = useState<"all" | "featured" | "installed">("all");
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [selected, setSelected] = useState<MarketConnectorEntry | null>(null);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [installReadPolicy, setInstallReadPolicy] = useState<PermissionAction>("allow");
  const [installWritePolicy, setInstallWritePolicy] = useState<PermissionAction>("ask");
  const [installing, setInstalling] = useState(false);

  // Per-connector expanded policy editor state
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState<Record<string, boolean>>({});
  const [draftReadPolicy, setDraftReadPolicy] = useState<Record<string, PermissionAction>>({});
  const [draftWritePolicy, setDraftWritePolicy] = useState<Record<string, PermissionAction>>({});
  const [draftPolicies, setDraftPolicies] = useState<Record<string, Record<string, PermissionAction>>>({});
  const [newMethodName, setNewMethodName] = useState<Record<string, string>>({});
  const [probedTools, setProbedTools] = useState<Record<string, string[]>>({});
  const [probedToolMetas, setProbedToolMetas] = useState<Record<string, ConnectorToolMeta[]>>({});

  const filteredConnectors = useMemo(() => {
    const query = searchQ.trim().toLowerCase();
    if (!query) return settings.connectors;
    return settings.connectors.filter(
      (c) =>
        (c.title || "").toLowerCase().includes(query) ||
        c.id.toLowerCase().includes(query) ||
        (c.description || "").toLowerCase().includes(query) ||
        (c.endpoint || "").toLowerCase().includes(query),
    );
  }, [settings.connectors, searchQ]);

  const reloadMarket = () => {
    void loadMarketConnectors({
      q: q.trim() || undefined,
      category: category || undefined,
      featured: marketTab === "featured" ? true : undefined,
      installed: marketTab === "installed" ? true : undefined,
      limit: 80,
    });
  };

  useEffect(() => {
    if (!marketOpen) return;
    const t = setTimeout(() => {
      reloadMarket();
    }, 150);
    return () => clearTimeout(t);
  }, [marketOpen, q, category, marketTab]);

  const openEditor = (c: ConnectorView) => {
    const next = expandedId === c.id ? null : c.id;
    setExpandedId(next);
    if (next) {
      setDraftReadPolicy((p) => ({ ...p, [c.id]: c.readPolicy ?? "allow" }));
      setDraftWritePolicy((p) => ({ ...p, [c.id]: c.writePolicy ?? "ask" }));
      setDraftPolicies((p) => ({ ...p, [c.id]: { ...(c.methodPolicies ?? {}) } }));
    }
  };

  const savePolicies = async (c: ConnectorView) => {
    const ok = await upsertConnector({
      id: c.id,
      title: c.title,
      description: c.description,
      transport: c.transport,
      endpoint: c.endpoint ?? undefined,
      command: c.command ?? undefined,
      includeInPrompt: c.includeInPrompt,
      requireAuth: c.requireAuth,
      enabled: c.enabled,
      aliases: c.aliases,
      allowedDomains: c.allowedDomains,
      authVaultKey: c.authVaultKey ?? undefined,
      onlyReviewedTools: c.onlyReviewedTools,
      reviewedTools: c.reviewedTools,
      readPolicy: draftReadPolicy[c.id] ?? c.readPolicy ?? "allow",
      writePolicy: draftWritePolicy[c.id] ?? c.writePolicy ?? "ask",
      methodPolicies: draftPolicies[c.id] ?? c.methodPolicies ?? {},
    });
    if (ok) showToast("权限策略已保存");
  };

  const testConnector = async (c: ConnectorView) => {
    const res = await api.testConnector(c.id);
    if (res.ok && res.data.ok !== false) {
      const names = (res.data.tools ?? []).map(normalizeProbedToolName).filter(Boolean);
      const metas = res.data.toolMetas ?? [];
      if (names.length) setProbedTools((p) => ({ ...p, [c.id]: names }));
      if (metas.length) setProbedToolMetas((p) => ({ ...p, [c.id]: metas }));
      if (names.length || metas.length) {
        const count = metas.length || names.length;
        showToast(res.data.message || `连接正常 · 探测到 ${count} 个工具`);
      } else {
        showToast(res.data.message || "连接正常");
      }
      void refreshConnectors();
    } else {
      showToast(!res.ok ? res.error : res.data.error || res.data.message || "连接测试失败");
    }
  };

  const openInstall = (entry: MarketConnectorEntry) => {
    setSelected(entry);
    setInstallReadPolicy("allow");
    setInstallWritePolicy("ask");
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
      const res = await installMarketConnector({
        id: selected.id,
        fields: fieldValues,
        enabled: true,
        readPolicy: installReadPolicy,
        writePolicy: installWritePolicy,
      });
      if (res.ok) {
        showToast(res.message);
        setSelected(null);
        reloadMarket();
      } else {
        showToast(res.error);
      }
    } finally {
      setInstalling(false);
    }
  };

  const handleUninstall = async (id: string) => {
    const res = await api.uninstallMarketConnector(id);
    if (!res.ok) return showToast(res.error);
    showToast("已卸载连接器");
    await refreshConnectors();
    if (marketOpen) reloadMarket();
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Kimi-style clean toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-xl bg-[#ededee] px-3 py-1.5 dark:bg-muted">
          <Icon name="search" size={14} className="shrink-0 text-muted-foreground" />
          <input
            data-testid="connectors-search"
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder="搜索已安装 MCP 或连接器…"
            className="h-7 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none"
          />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Pill
            testId="open-mcp-import-btn"
            primary
            icon="plus"
            label="导入 MCP"
            onClick={() => setImportOpen(true)}
          />
          <Pill
            icon="store"
            label="连接器市场"
            onClick={() => setMarketOpen(true)}
          />
        </div>
      </div>

      {/* ExtensionRow-style installed list */}
      <div className="flex flex-col gap-2">
        {filteredConnectors.map((c) => {
          const isOpen = expandedId === c.id;
          const isAdv = Boolean(advancedOpen[c.id]);
          const readPol = draftReadPolicy[c.id] ?? c.readPolicy ?? "allow";
          const writePol = draftWritePolicy[c.id] ?? c.writePolicy ?? "ask";
          const policies = draftPolicies[c.id] ?? c.methodPolicies ?? {};
          const toolMetas = probedToolMetas[c.id]?.length
            ? probedToolMetas[c.id]
            : c.discoveredTools ?? [];
          const probedNames = Array.from(
            new Set([
              ...(probedTools[c.id] ?? []),
              ...toolMetas.map((m) => m.name),
            ]),
          );
          const customMethods = Object.entries(policies).filter(([k]) => k !== "*");

          return (
            <div key={c.id} className="flex flex-col gap-2.5 rounded-2xl bg-[#ededee] p-3.5 dark:bg-muted">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-background/90 text-foreground ring-1 ring-border/70">
                  <Icon name="plug" size={16} />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        c.connected ? "bg-emerald-500" : "bg-muted-foreground/40",
                      )}
                      title={c.connected ? "已连接" : "未连接"}
                    />
                    <span className="truncate text-sm font-semibold text-foreground">{c.title || c.id}</span>
                    <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {transportBadgeLabel(c.transport)}
                    </span>
                    <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                      读:{shortPolicyLabel(c.readPolicy, "allow")} · 写:{shortPolicyLabel(c.writePolicy, "ask")}
                    </span>
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {c.description || c.endpoint || c.command || c.id}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Pill testId={`connector-test-${c.id}`} label="探测" onClick={() => void testConnector(c)} />
                  <Pill
                    testId={`connector-policy-toggle-${c.id}`}
                    label={isOpen ? "收起" : "权限"}
                    onClick={() => openEditor(c)}
                  />
                  <button
                    type="button"
                    aria-label={`删除 ${c.title || c.id}`}
                    title="删除"
                    onClick={() => void deleteConnector(c.id)}
                    className="flex size-8 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition hover:bg-background hover:text-destructive"
                  >
                    <Icon name="trash" size={14} />
                  </button>
                  <Switch label={c.title || c.id} checked={c.enabled} onChange={() => void toggleConnector(c.id)} />
                </div>
              </div>

              {!isOpen && toolMetas.length ? <ToolMetaChips tools={toolMetas} /> : null}

              {isOpen ? (
                <div
                  data-testid={`connector-policy-editor-${c.id}`}
                  className="animate-panel-in flex flex-col gap-3 border-t border-border/70 pt-3"
                >
                  <ReadWritePolicyPicker
                    idPrefix={`connector-${c.id}`}
                    readPolicy={readPol}
                    writePolicy={writePol}
                    onReadChange={(v) => setDraftReadPolicy((p) => ({ ...p, [c.id]: v }))}
                    onWriteChange={(v) => setDraftWritePolicy((p) => ({ ...p, [c.id]: v }))}
                  />

                  {toolMetas.length ? (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-[11px] font-semibold text-muted-foreground">
                        已发现工具（{toolMetas.length} 个）
                      </span>
                      <ToolMetaChips tools={toolMetas} />
                    </div>
                  ) : null}

                  <div className="rounded-xl border border-border/70 bg-background/60">
                    <button
                      type="button"
                      data-testid={`connector-advanced-toggle-${c.id}`}
                      aria-expanded={isAdv}
                      onClick={() => setAdvancedOpen((p) => ({ ...p, [c.id]: !p[c.id] }))}
                      className="flex w-full cursor-pointer items-center justify-between px-3 py-2 text-left text-xs font-medium text-foreground"
                    >
                      <span>高级：单个工具覆盖{customMethods.length ? `（${customMethods.length}）` : ""}</span>
                      <Icon
                        name="chevronRight"
                        size={13}
                        className={cn("text-muted-foreground transition-transform", isAdv && "rotate-90")}
                      />
                    </button>

                    {isAdv ? (
                      <div
                        data-testid={`connector-advanced-policies-${c.id}`}
                        className="animate-panel-in flex flex-col gap-2.5 border-t border-border/70 p-3"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="min-w-0 flex-1 text-muted-foreground">默认兜底策略（`*`）</span>
                          <GlassSelect
                            aria-label="默认兜底策略"
                            value={policies["*"] ?? "ask"}
                            onChange={(v) =>
                              setDraftPolicies((p) => ({
                                ...p,
                                [c.id]: { ...policies, "*": v },
                              }))
                            }
                            options={METHOD_POLICY_OPTIONS}
                            className="w-[164px] bg-muted"
                          />
                        </div>

                        {probedNames.length ? (
                          <div className="flex items-center justify-between gap-2 rounded-lg bg-muted/60 px-2.5 py-1.5 text-[11px]">
                            <span className="text-muted-foreground">可导入 {probedNames.length} 个探测工具</span>
                            <Pill
                              testId={`connector-import-tools-${c.id}`}
                              label="一键导入工具"
                              onClick={() => {
                                const merged = { ...policies };
                                for (const name of probedNames) {
                                  if (!merged[name]) merged[name] = "ask";
                                }
                                setDraftPolicies((p) => ({ ...p, [c.id]: merged }));
                                showToast(`已导入 ${probedNames.length} 个工具规则`);
                              }}
                            />
                          </div>
                        ) : null}

                        <div className="flex gap-2">
                          <input
                            value={newMethodName[c.id] ?? ""}
                            onChange={(e) => setNewMethodName((p) => ({ ...p, [c.id]: e.target.value }))}
                            placeholder="工具方法名，如 delete_repo"
                            className="h-9 flex-1 rounded-xl bg-muted px-3 font-mono text-xs outline-none"
                          />
                          <Pill
                            label="添加"
                            onClick={() => {
                              const name = (newMethodName[c.id] ?? "").trim();
                              if (!name) return;
                              setDraftPolicies((p) => ({ ...p, [c.id]: { ...policies, [name]: "ask" } }));
                              setNewMethodName((p) => ({ ...p, [c.id]: "" }));
                            }}
                          />
                        </div>

                        {customMethods.map(([method, action]) => (
                          <div key={method} className="flex items-center justify-between gap-2 text-xs">
                            <code className="min-w-0 flex-1 truncate font-mono text-foreground">{method}</code>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <GlassSelect
                                aria-label={`${method} 策略`}
                                value={action}
                                onChange={(v) =>
                                  setDraftPolicies((p) => ({
                                    ...p,
                                    [c.id]: { ...policies, [method]: v },
                                  }))
                                }
                                options={[
                                  { value: "allow", label: "allow" },
                                  { value: "ask", label: "ask" },
                                  { value: "deny", label: "deny" },
                                ]}
                                className="min-h-8 w-[92px] bg-muted"
                              />
                              <button
                                type="button"
                                aria-label={`移除 ${method}`}
                                onClick={() => {
                                  const next = { ...policies };
                                  delete next[method];
                                  setDraftPolicies((p) => ({ ...p, [c.id]: next }));
                                }}
                                className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive"
                              >
                                <Icon name="close" size={12} />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex justify-end gap-2">
                    <Pill label="取消" onClick={() => setExpandedId(null)} />
                    <Pill
                      testId={`connector-policy-save-${c.id}`}
                      primary
                      label="保存策略"
                      onClick={() => void savePolicies(c)}
                    />
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
        {!filteredConnectors.length ? (
          <p className="rounded-2xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            {searchQ.trim()
              ? "未找到匹配的连接器"
              : "暂未安装连接器，点击「导入 MCP」粘贴配置或进入「连接器市场」一键添加。"}
          </p>
        ) : null}
      </div>

      {importOpen ? <McpImportModal onClose={() => setImportOpen(false)} /> : null}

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
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-xl bg-muted px-3 py-1.5">
                <Icon name="search" size={15} className="text-muted-foreground" />
                <input
                  data-testid="market-search"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="搜索连接器名称、类别或关键词…"
                  className="h-7 flex-1 bg-transparent text-sm text-foreground outline-none"
                />
              </div>
              <div className="flex rounded-full bg-muted p-0.5 text-xs">
                {([
                  ["all", "全部"],
                  ["featured", "推荐"],
                  ["installed", "已安装"],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setMarketTab(id)}
                    className={cn(
                      "cursor-pointer rounded-full px-3 py-1 font-medium transition",
                      marketTab === id ? "bg-card text-foreground shadow-xs" : "text-muted-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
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
                全部分类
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
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <span className="text-[10px] text-muted-foreground">{transportBadgeLabel(entry.transport)} · {entry.authFlow}</span>
                      <div className="flex items-center gap-1.5">
                        {entry.installed ? (
                          <Pill danger label="卸载" onClick={() => void handleUninstall(entry.id)} />
                        ) : null}
                        <Pill
                          testId={`market-install-btn-${entry.id}`}
                          primary={!entry.installed}
                          label={entry.installed ? "重新配置" : "安装"}
                          onClick={() => openInstall(entry)}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </ModalShell>
      ) : null}

      {selected ? (
        <ModalShell testId="market-install-modal" label={`安装 ${selected.title}`} onClose={() => setSelected(null)} className="max-w-[500px]">
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">安装 {selected.title}</h3>
            <RoundButton icon="close" label="取消" onClick={() => setSelected(null)} />
          </div>
          <div className="oka-thin-scroll flex max-h-[65dvh] flex-col gap-3 overflow-y-auto p-5">
            <p className="text-xs text-muted-foreground">{selected.description}</p>
            {selected.exampleQueries?.length ? (
              <div className="flex flex-col gap-1.5 rounded-xl bg-muted/60 p-3">
                <span className="text-[11px] font-semibold text-muted-foreground">试试这样问</span>
                <div className="flex flex-wrap gap-1.5">
                  {selected.exampleQueries.map((eq, idx) => (
                    <button
                      key={`${selected.id}-eq-${idx}`}
                      type="button"
                      data-testid={`market-example-query-${idx}`}
                      onClick={() => {
                        setSelected(null);
                        setMarketOpen(false);
                        prefillAndFocusChat(eq);
                      }}
                      className="cursor-pointer rounded-full border border-border/80 bg-background px-2.5 py-1 text-left text-[11px] text-foreground transition hover:border-primary/50 hover:text-primary"
                    >
                      {eq}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <ReadWritePolicyPicker
              idPrefix="market-install"
              readPolicy={installReadPolicy}
              writePolicy={installWritePolicy}
              onReadChange={setInstallReadPolicy}
              onWriteChange={setInstallWritePolicy}
            />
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
