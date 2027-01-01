import React, { useEffect, useMemo, useRef, useState } from "react";
import { ModalShell, Pill, RoundButton, Switch } from "../../design/controls.tsx";
import { Icon, type IconName } from "../../design/icons.tsx";
import { cn, isSafeResourceUrl } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import {
  deletePlugin,
  importPlugin,
  prefillAndFocusChat,
  refreshPlugins,
  togglePlugin,
} from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast } from "../../store/uiStore.ts";
import type { PluginBundleView, PluginShowcaseItem } from "../../types/index.ts";
import { ConnectorsSection } from "../settings/ConnectorsSection.tsx";
import { SkillsSection } from "../settings/SkillsSection.tsx";

function categoryIcon(category: string): IconName {
  const c = category.toLowerCase();
  if (c.includes("data") || c.includes("数据") || c.includes("表格")) return "table";
  if (c.includes("code") || c.includes("开发") || c.includes("工程")) return "cpu";
  if (c.includes("doc") || c.includes("写作") || c.includes("文档")) return "doc";
  if (c.includes("design") || c.includes("创意") || c.includes("图像")) return "palette";
  if (c.includes("search") || c.includes("研究") || c.includes("信息")) return "globe";
  return "sparkles";
}

function resolveShowcases(p: PluginBundleView): PluginShowcaseItem[] {
  if (p.showcases?.length) return p.showcases;
  return (p.exampleQueries ?? []).map((q, idx) => ({
    id: `${p.id}-eq-${idx}`,
    text: q,
    query: q,
  }));
}

function PluginIcon({ plugin, size = 38 }: { plugin: PluginBundleView; size?: number }) {
  const safe = plugin.iconUrl && isSafeResourceUrl(plugin.iconUrl, true) ? plugin.iconUrl : null;
  if (safe) {
    return (
      <img
        src={safe}
        alt={plugin.displayName || plugin.name}
        style={{ width: size, height: size }}
        className="shrink-0 rounded-xl bg-muted object-cover ring-1 ring-border/60"
      />
    );
  }
  return (
    <div
      style={{ width: size, height: size }}
      className="flex shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/15"
    >
      <Icon name={categoryIcon(plugin.category)} size={Math.round(size * 0.48)} />
    </div>
  );
}

function PluginDetailModal({
  plugin,
  onClose,
}: {
  plugin: PluginBundleView;
  onClose: () => void;
}) {
  const showcases = resolveShowcases(plugin);
  return (
    <ModalShell
      testId="plugin-detail-modal"
      label={plugin.displayName || plugin.name}
      onClose={onClose}
      className="max-h-[84dvh] max-w-[680px]"
    >
      <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <PluginIcon plugin={plugin} size={44} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="truncate text-base font-semibold text-foreground">
                {plugin.displayName || plugin.name}
              </h2>
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                v{plugin.version || "1.0.0"}
              </span>
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[10px] font-medium",
                  plugin.source === "builtin"
                    ? "bg-blue-500/12 text-blue-700 dark:text-blue-300"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {plugin.source === "builtin" ? "内置" : "自定义"}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {plugin.author ? `${plugin.author} · ` : ""}{plugin.category || "通用"}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Switch
            label={plugin.displayName || plugin.name}
            checked={plugin.enabled}
            onChange={() => void togglePlugin(plugin.id)}
          />
          <RoundButton icon="close" label="关闭详情" onClick={onClose} />
        </div>
      </div>

      <div className="oka-thin-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
        <p className="text-sm leading-relaxed text-foreground/90">{plugin.description}</p>

        {showcases.length ? (
          <div className="flex flex-col gap-2.5">
            <h3 className="text-xs font-semibold text-muted-foreground">场景示例与一键试跑</h3>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {showcases.map((sc) => {
                const imgUrl =
                  sc.media?.type === "image" && sc.media.url && isSafeResourceUrl(sc.media.url, true)
                    ? sc.media.url
                    : null;
                return (
                  <div
                    key={sc.id}
                    className="flex flex-col justify-between gap-2.5 rounded-2xl border border-border bg-muted/40 p-3"
                  >
                    {imgUrl ? (
                      <img
                        src={imgUrl}
                        alt={sc.media?.alt || sc.text}
                        className="h-28 w-full rounded-xl object-cover"
                      />
                    ) : null}
                    <div className="text-xs font-medium leading-snug text-foreground">{sc.text}</div>
                    <div>
                      <Pill
                        testId={`showcase-try-${sc.id}`}
                        primary
                        label="一键试跑"
                        icon="sparkles"
                        onClick={() => {
                          onClose();
                          prefillAndFocusChat(sc.query);
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-xl bg-muted/60 p-3">
            <div className="text-[11px] font-semibold text-muted-foreground">
              绑定 MCP 连接器（{plugin.connectorIds?.length ?? 0}）
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {plugin.connectorIds?.length ? (
                plugin.connectorIds.map((id) => (
                  <span key={id} className="rounded-full bg-background px-2 py-0.5 font-mono text-[11px] text-foreground">
                    {id}
                  </span>
                ))
              ) : (
                <span className="text-xs text-muted-foreground">无</span>
              )}
            </div>
          </div>

          <div className="rounded-xl bg-muted/60 p-3">
            <div className="text-[11px] font-semibold text-muted-foreground">
              包含技能（{plugin.skillIds?.length ?? 0}）
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {plugin.skillIds?.length ? (
                plugin.skillIds.map((id) => (
                  <span key={id} className="rounded-full bg-background px-2 py-0.5 font-mono text-[11px] text-foreground">
                    {id}
                  </span>
                ))
              ) : (
                <span className="text-xs text-muted-foreground">无</span>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-border px-5 py-3">
        <div>
          {plugin.source !== "builtin" ? (
            <Pill
              danger
              label="移除插件包"
              onClick={() => {
                onClose();
                void deletePlugin(plugin.id);
              }}
            />
          ) : null}
        </div>
        <Pill label="完成" onClick={onClose} />
      </div>
    </ModalShell>
  );
}

function PluginImportModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<"upload" | "json">("json");
  const [file, setFile] = useState<File | null>(null);
  const [manifestJson, setManifestJson] = useState("");
  const [mcpJson, setMcpJson] = useState("");
  const [skillMarkdown, setSkillMarkdown] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const submit = async () => {
    setErr(null);
    setBusy(true);
    try {
      if (tab === "upload") {
        if (!file) {
          setErr("请先选择 .zip / .oka-plugin / .minimax-plugin 插件包文件");
          return;
        }
        const form = new FormData();
        form.append("file", file);
        const res = await importPlugin(form);
        if (!res.ok) {
          setErr(res.error || "导入插件包失败");
          return;
        }
        showToast(`已导入插件包：${res.plugin.displayName || res.plugin.name}`);
        onClose();
        return;
      }

      if (!manifestJson.trim()) {
        setErr("请粘贴插件 manifest JSON");
        return;
      }
      const res = await importPlugin({
        manifestJson: manifestJson.trim(),
        mcpJson: mcpJson.trim() || undefined,
        skillMarkdown: skillMarkdown.trim() || undefined,
      });
      if (!res.ok) {
        setErr(res.error || "导入插件包失败");
        return;
      }
      showToast(`已导入插件包：${res.plugin.displayName || res.plugin.name}`);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      testId="plugin-import-modal"
      label="导入插件包"
      onClose={onClose}
      className="max-h-[85dvh] max-w-[580px]"
    >
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">导入插件包</h3>
          <p className="text-xs text-muted-foreground">一次安装关联的 MCP 连接器、技能与示例指令</p>
        </div>
        <RoundButton icon="close" label="关闭" onClick={onClose} />
      </div>

      <div className="oka-thin-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-5">
        <div className="grid grid-cols-2 rounded-full bg-muted p-0.5 text-xs font-medium">
          <button
            type="button"
            data-testid="plugin-import-tab-upload"
            onClick={() => {
              setErr(null);
              setTab("upload");
            }}
            className={cn(
              "cursor-pointer rounded-full py-1.5 transition",
              tab === "upload" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground",
            )}
          >
            上传插件包
          </button>
          <button
            type="button"
            data-testid="plugin-import-tab-json"
            onClick={() => {
              setErr(null);
              setTab("json");
            }}
            className={cn(
              "cursor-pointer rounded-full py-1.5 transition",
              tab === "json" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground",
            )}
          >
            JSON 粘贴
          </button>
        </div>

        {tab === "upload" ? (
          <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border bg-muted/40 px-4 py-8 text-center">
            <input
              ref={fileRef}
              type="file"
              accept=".zip,.oka-plugin,.minimax-plugin"
              className="hidden"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setErr(null);
              }}
            />
            <Icon name="folder" size={28} className="text-muted-foreground" />
            <div className="text-xs text-muted-foreground">
              支持 <code className="font-mono">.zip</code>、<code className="font-mono">.oka-plugin</code>、<code className="font-mono">.minimax-plugin</code>
            </div>
            <Pill label={file ? `已选：${file.name}` : "选择插件包文件"} onClick={() => fileRef.current?.click()} />
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">manifestJson *</span>
              <textarea
                data-testid="plugin-import-manifest"
                rows={5}
                value={manifestJson}
                onChange={(e) => setManifestJson(e.target.value)}
                placeholder='{"name":"my-plugin","displayName":"我的插件","version":"1.0.0"}'
                className="rounded-xl bg-muted p-3 font-mono text-xs text-foreground outline-none ring-primary/40 focus:ring-2"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">mcpJson（可选）</span>
              <textarea
                data-testid="plugin-import-mcp"
                rows={3}
                value={mcpJson}
                onChange={(e) => setMcpJson(e.target.value)}
                placeholder='{"mcpServers":{...}}'
                className="rounded-xl bg-muted p-3 font-mono text-xs text-foreground outline-none ring-primary/40 focus:ring-2"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">skillMarkdown（可选）</span>
              <textarea
                data-testid="plugin-import-skill"
                rows={3}
                value={skillMarkdown}
                onChange={(e) => setSkillMarkdown(e.target.value)}
                placeholder="# 技能说明..."
                className="rounded-xl bg-muted p-3 font-mono text-xs text-foreground outline-none ring-primary/40 focus:ring-2"
              />
            </label>
          </div>
        )}

        {err ? (
          <div role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {err}
          </div>
        ) : null}
      </div>

      <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
        <Pill label="取消" onClick={onClose} />
        <Pill
          testId="plugin-import-submit"
          primary
          disabled={busy}
          label={busy ? "导入中…" : "确认导入"}
          onClick={() => void submit()}
        />
      </div>
    </ModalShell>
  );
}

export function PluginsView() {
  const plugins = useStore(settingsStore, (s) => s.plugins);
  const [tab, setTab] = useState<"bundles" | "connectors" | "skills">("bundles");
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [detailId, setDetailId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  useEffect(() => {
    void refreshPlugins();
  }, []);

  const categories = useMemo(
    () => Array.from(new Set(plugins.map((p) => p.category).filter(Boolean))),
    [plugins],
  );

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    return plugins.filter((p) => {
      if (category && p.category !== category) return false;
      if (!query) return true;
      return (
        (p.displayName || "").toLowerCase().includes(query) ||
        (p.name || "").toLowerCase().includes(query) ||
        (p.description || "").toLowerCase().includes(query) ||
        (p.category || "").toLowerCase().includes(query)
      );
    });
  }, [plugins, q, category]);

  const activeDetail = useMemo(
    () => (detailId ? plugins.find((p) => p.id === detailId) ?? null : null),
    [detailId, plugins],
  );

  return (
    <div data-testid="plugins-view" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4 sm:px-7">
        <div className="min-w-0">
          <h1 className="text-lg font-bold tracking-tight text-foreground">插件与技能中心</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            统一管理精选插件包、MCP 连接器市场与专业技能库
          </p>
        </div>

        <div className="flex flex-wrap rounded-full bg-muted p-1 text-xs font-medium">
          {([
            ["bundles", "精选插件包"],
            ["connectors", "MCP 连接器与市场"],
            ["skills", "技能库"],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              data-testid={`plugins-tab-${id}`}
              onClick={() => setTab(id)}
              className={cn(
                "cursor-pointer rounded-full px-3 py-1.5 transition",
                tab === id ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      <div className="oka-thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-7">
        <div className="mx-auto max-w-5xl pb-8">
          {tab === "bundles" ? (
            <div className="animate-panel-in flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-xl bg-[#ededee] px-3 py-1.5 dark:bg-muted">
                  <Icon name="search" size={14} className="shrink-0 text-muted-foreground" />
                  <input
                    data-testid="plugins-search"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    placeholder="搜索插件包名称、分类或能力…"
                    className="h-7 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none"
                  />
                </div>
                <Pill
                  testId="open-plugin-import-btn"
                  primary
                  icon="plus"
                  label="导入插件包"
                  onClick={() => setImportOpen(true)}
                />
              </div>

              {categories.length ? (
                <div className="oka-thin-scroll flex gap-1.5 overflow-x-auto pb-0.5">
                  <button
                    type="button"
                    onClick={() => setCategory("")}
                    className={cn(
                      "shrink-0 cursor-pointer rounded-full px-3 py-1 text-xs font-medium",
                      !category ? "bg-foreground text-background" : "bg-muted text-muted-foreground hover:text-foreground",
                    )}
                  >
                    全部分类
                  </button>
                  {categories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategory(cat)}
                      className={cn(
                        "shrink-0 cursor-pointer rounded-full px-3 py-1 text-xs font-medium",
                        category === cat ? "bg-foreground text-background" : "bg-muted text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              ) : null}

              {filtered.length ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {filtered.map((p) => {
                    const inlineShowcases = resolveShowcases(p).slice(0, 2);
                    return (
                      <div
                        key={p.id}
                        data-testid={`plugin-card-${p.id}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => setDetailId(p.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setDetailId(p.id);
                          }
                        }}
                        className="flex cursor-pointer flex-col justify-between gap-3 rounded-2xl border border-border bg-card p-4 text-left transition hover:border-primary/40 hover:shadow-sm"
                      >
                        <div className="flex flex-col gap-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <PluginIcon plugin={p} size={38} />
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate text-sm font-semibold text-foreground">
                                    {p.displayName || p.name}
                                  </span>
                                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                    v{p.version || "1.0.0"}
                                  </span>
                                </div>
                                <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                                  <span>{p.source === "builtin" ? "内置" : "自定义"}</span>
                                  {p.category ? <span>· {p.category}</span> : null}
                                </div>
                              </div>
                            </div>
                            <div
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                              className="shrink-0"
                            >
                              <Switch
                                label={p.displayName || p.name}
                                checked={p.enabled}
                                onChange={() => void togglePlugin(p.id)}
                              />
                            </div>
                          </div>

                          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                            {p.description}
                          </p>

                          {inlineShowcases.length ? (
                            <div className="flex flex-wrap gap-1.5">
                              {inlineShowcases.map((sc) => (
                                <button
                                  key={sc.id}
                                  type="button"
                                  data-testid={`plugin-inline-showcase-${sc.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    prefillAndFocusChat(sc.query);
                                  }}
                                  className="max-w-full cursor-pointer truncate rounded-full bg-muted/90 px-2.5 py-1 text-[11px] font-medium text-foreground transition hover:bg-primary/12 hover:text-primary"
                                >
                                  {sc.text}
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </div>

                        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
                          <div className="flex items-center gap-2 tabular-nums">
                            <span>MCP {p.connectorIds?.length ?? 0}</span>
                            <span>·</span>
                            <span>技能 {p.skillIds?.length ?? 0}</span>
                          </div>
                          {p.source !== "builtin" ? (
                            <button
                              type="button"
                              aria-label={`删除 ${p.displayName || p.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void deletePlugin(p.id);
                              }}
                              className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive"
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          ) : (
                            <span className="text-[10px]">查看详情</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border py-14 text-muted-foreground">
                  <Icon name="plug" size={28} />
                  <p className="text-sm">{q.trim() || category ? "没有匹配的插件包" : "暂无插件包"}</p>
                  <p className="text-xs">点击右上角「导入插件包」添加自定义插件包。</p>
                </div>
              )}
            </div>
          ) : tab === "connectors" ? (
            <div className="animate-panel-in">
              <ConnectorsSection />
            </div>
          ) : (
            <div className="animate-panel-in">
              <SkillsSection />
            </div>
          )}
        </div>
      </div>

      {activeDetail ? <PluginDetailModal plugin={activeDetail} onClose={() => setDetailId(null)} /> : null}
      {importOpen ? <PluginImportModal onClose={() => setImportOpen(false)} /> : null}
    </div>
  );
}
