import React, { useMemo, useRef, useState } from "react";
import { ModalShell, Pill, RoundButton, Switch } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import { api, deleteSkill, loadSkillDetail, toggleSkill, upsertSkill } from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast } from "../../store/uiStore.ts";
import type { SkillDetailView } from "../../types/index.ts";
import { MarkdownContent } from "../chat/MarkdownContent.tsx";

function parseProtectedPaths(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,，\n]+/)
        .map((p) => p.trim())
        .filter(Boolean),
    ),
  );
}

function SkillImportModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: () => Promise<void>;
}) {
  const [tab, setTab] = useState<"paste" | "upload" | "url">("paste");
  const [markdown, setMarkdown] = useState("");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [protectedRaw, setProtectedRaw] = useState("");
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const canSubmit =
    tab === "paste" ? markdown.trim().length > 0 : tab === "url" ? url.trim().length > 0 : file !== null;

  const submit = async () => {
    if (!canSubmit || busy) return;
    setBusy(true);
    try {
      const protectedPaths = parseProtectedPaths(protectedRaw);
      const res =
        tab === "upload" && file
          ? await (() => {
              const fd = new FormData();
              fd.append("file", file);
              if (protectedPaths.length) fd.append("protectedPaths", JSON.stringify(protectedPaths));
              return api.importSkill(fd);
            })()
          : await api.importSkill({
              ...(tab === "paste"
                ? { source: "markdown" as const, rawMarkdown: markdown.trim() }
                : { source: "url" as const, url: url.trim() }),
              protectedPaths: protectedPaths.length ? protectedPaths : undefined,
            });
      if (!res.ok) {
        showToast(res.error || "导入 Skill 失败");
        return;
      }
      await onImported();
      showToast(`已导入技能「${res.data.title || res.data.name}」`);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell testId="skill-import-modal" label="导入 Skill" onClose={onClose} className="max-w-[580px]">
      <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">导入 Skill</h3>
          <p className="text-xs text-muted-foreground">支持粘贴 SKILL.md、上传 .md/.zip 包或从 URL 拉取</p>
        </div>
        <RoundButton icon="close" label="关闭" onClick={onClose} />
      </div>

      <div className="flex gap-1 border-b border-border px-5 py-2">
        {([
          ["paste", "粘贴 SKILL.md"],
          ["upload", "上传 .md 或 .zip"],
          ["url", "从 URL 导入"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            data-testid={`skill-import-tab-${id}`}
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

      <div className="flex flex-col gap-3 p-5">
        {tab === "paste" ? (
          <textarea
            data-testid="skill-import-md-input"
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            rows={8}
            placeholder={"---\nname: my-skill\ndescription: 示例技能说明\n---\n\n# 执行步骤\n1. ..."}
            className="oka-thin-scroll rounded-xl border border-border bg-muted/60 p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-primary"
          />
        ) : null}

        {tab === "upload" ? (
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border bg-muted/40 p-6 text-center">
            <input
              ref={fileRef}
              type="file"
              accept=".md,.markdown,.zip"
              className="hidden"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
            <Icon name="doc" size={26} className="text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              {file ? `${file.name}（${Math.ceil(file.size / 1024)} KB）` : "选择 SKILL.md 或包含 references/ 的 .zip 包"}
            </p>
            <Pill label={file ? "重新选择" : "选择文件"} onClick={() => fileRef.current?.click()} />
          </div>
        ) : null}

        {tab === "url" ? (
          <input
            data-testid="skill-import-url-input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://raw.githubusercontent.com/.../SKILL.md"
            className="h-10 rounded-xl bg-muted px-3 font-mono text-xs text-foreground outline-none"
          />
        ) : null}

        <label className="flex flex-col gap-1">
          <span className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
            <Icon name="shield" size={11} />
            <span>受保护路径（可选，逗号分隔）</span>
          </span>
          <input
            value={protectedRaw}
            onChange={(e) => setProtectedRaw(e.target.value)}
            placeholder="例如：scripts/, config/prod.yaml"
            className="h-9 rounded-xl bg-muted px-3 font-mono text-xs text-foreground outline-none"
          />
        </label>
      </div>

      <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
        <Pill label="取消" onClick={onClose} />
        <Pill
          testId="skill-import-confirm-btn"
          primary
          disabled={!canSubmit || busy}
          label={busy ? "导入中…" : "导入"}
          onClick={() => void submit()}
        />
      </div>
    </ModalShell>
  );
}

function SkillDetailsView({
  skill,
  onClose,
  onEdit,
  onDelete,
  onToggle,
}: {
  skill: SkillDetailView;
  onClose: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onToggle: () => void;
}) {
  const [selectedFile, setSelectedFile] = useState("SKILL.md");
  const [fileContent, setFileContent] = useState(skill.manualMarkdown || skill.description || "");
  const [fileIsMarkdown, setFileIsMarkdown] = useState(true);
  const [loadingFile, setLoadingFile] = useState(false);

  const editable = skill.source !== "builtin" && skill.source !== "system";
  const fileTree = ["SKILL.md", ...(skill.references ?? [])];

  const openFile = async (path: string) => {
    setSelectedFile(path);
    if (path === "SKILL.md") {
      setFileContent(skill.manualMarkdown || skill.description || "");
      setFileIsMarkdown(true);
      return;
    }
    setLoadingFile(true);
    try {
      const res = await api.getSkillFile(skill.id, path);
      if (res.ok && res.data) {
        setFileContent(res.data.content ?? "");
        setFileIsMarkdown(Boolean(res.data.isMarkdown));
      } else {
        showToast(!res.ok ? res.error || "加载文件失败" : "加载文件失败");
        setFileContent("");
        setFileIsMarkdown(false);
      }
    } finally {
      setLoadingFile(false);
    }
  };

  return (
    <ModalShell
      testId="skill-details-modal"
      label={skill.title || skill.name}
      onClose={onClose}
      className="h-[82dvh] max-w-[860px]"
    >
      {/* Hero header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
            <Icon name="sparkles" size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="truncate text-sm font-semibold text-foreground">{skill.title || skill.name}</h3>
              {skill.source ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {skill.source}
                </span>
              ) : null}
              {skill.protectedPaths?.length ? (
                <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                  <Icon name="shield" size={10} />
                  <span>保护 {skill.protectedPaths.length}</span>
                </span>
              ) : null}
            </div>
            <p className="truncate text-xs text-muted-foreground">{skill.description || skill.id}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Switch label={skill.title || skill.name} checked={skill.enabled} onChange={onToggle} />
          {editable ? <Pill label="编辑" onClick={onEdit} /> : null}
          {editable ? <Pill danger label="删除" onClick={onDelete} /> : null}
          <RoundButton icon="close" label="关闭" onClick={onClose} />
        </div>
      </div>

      {/* Left file tree + right Markdown preview */}
      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <aside
          data-testid="skill-file-tree"
          className="oka-thin-scroll flex shrink-0 gap-1 overflow-x-auto border-b border-border bg-background/50 p-2.5 sm:w-[210px] sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:border-r"
        >
          {fileTree.map((path) => (
            <button
              key={path}
              type="button"
              data-testid={`skill-file-${path}`}
              onClick={() => void openFile(path)}
              className={cn(
                "flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left font-mono text-xs transition",
                selectedFile === path
                  ? "bg-muted font-medium text-foreground"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <Icon name="doc" size={13} className="shrink-0" />
              <span className="truncate">{path}</span>
            </button>
          ))}
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-border/60 px-4 py-2">
            <span className="truncate font-mono text-xs font-medium text-foreground">{selectedFile}</span>
            <Pill
              icon="copy"
              label="复制"
              onClick={() => {
                void navigator.clipboard?.writeText(fileContent);
                showToast("已复制文件内容");
              }}
            />
          </div>
          <div className="oka-thin-scroll min-h-0 flex-1 overflow-y-auto p-5">
            {loadingFile ? (
              <p className="text-xs text-muted-foreground">加载文件中…</p>
            ) : fileIsMarkdown ? (
              <MarkdownContent text={fileContent || "（空文件）"} />
            ) : (
              <pre className="whitespace-pre-wrap break-words rounded-xl bg-muted/50 p-4 font-mono text-xs text-foreground">
                {fileContent || "（空文件）"}
              </pre>
            )}
          </div>
        </div>
      </div>
    </ModalShell>
  );
}

export function SkillsSection() {
  const settings = useStore(settingsStore);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [viewing, setViewing] = useState<SkillDetailView | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftId, setDraftId] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftDesc, setDraftDesc] = useState("");
  const [draftMd, setDraftMd] = useState("");
  const [draftProtected, setDraftProtected] = useState("");

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const s of settings.skills) {
      if (s.category) set.add(s.category);
    }
    return Array.from(set).sort();
  }, [settings.skills]);

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    return settings.skills.filter((s) => {
      if (category && s.category !== category) return false;
      if (
        query &&
        !(s.title ?? "").toLowerCase().includes(query) &&
        !s.name.toLowerCase().includes(query) &&
        !s.id.toLowerCase().includes(query) &&
        !s.description.toLowerCase().includes(query)
      ) {
        return false;
      }
      return true;
    });
  }, [settings.skills, q, category]);

  const refreshSkills = async () => {
    const list = await api.listSkills();
    if (list.ok) settingsStore.setState({ skills: list.data ?? [] });
  };

  const openCreate = () => {
    setEditingId(null);
    setDraftId("");
    setDraftName("");
    setDraftDesc("");
    setDraftMd("");
    setDraftProtected("");
    setEditorOpen(true);
  };

  const openEdit = async (skillId: string) => {
    const detail = await loadSkillDetail(skillId);
    if (!detail) return;
    setViewing(null);
    setEditingId(detail.id);
    setDraftId(detail.id);
    setDraftName(detail.title || detail.name);
    setDraftDesc(detail.description || "");
    setDraftMd(detail.manualMarkdown || "");
    setDraftProtected((detail.protectedPaths ?? []).join(", "));
    setEditorOpen(true);
  };

  const saveSkill = async () => {
    const slug = (editingId ?? draftId).trim().toLowerCase();
    const title = draftName.trim();
    if (!slug || !title) {
      showToast("请填写技能 ID 和技能名称");
      return;
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug)) {
      showToast("技能 ID 须以小写字母或数字开头，仅支持 a-z、0-9、.、_、-（1–64 字符）");
      return;
    }
    const description = draftDesc.trim() || title;
    if (/[\r\n]/.test(description)) {
      showToast("简短描述不能包含换行符");
      return;
    }
    const protectedPaths = parseProtectedPaths(draftProtected);
    const ok = await upsertSkill({
      id: slug,
      name: slug,
      title,
      description,
      category: "custom",
      includeInPrompt: true,
      manualMarkdown: draftMd,
      enabled: true,
      protectedPaths,
    });
    if (ok) {
      setEditorOpen(false);
      setEditingId(null);
      showToast(editingId ? "技能已更新" : "技能已创建");
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-xl bg-[#ededee] px-3 py-1.5 dark:bg-muted">
          <Icon name="search" size={14} className="shrink-0 text-muted-foreground" />
          <input
            data-testid="skills-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={`搜索技能（共 ${settings.skills.length} 项）…`}
            className="h-7 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none"
          />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Pill
            testId="open-skill-import-btn"
            primary
            icon="plus"
            label="导入 Skill"
            onClick={() => setImportOpen(true)}
          />
          <Pill testId="skill-create-btn" label="新建技能" onClick={openCreate} />
        </div>
      </div>

      {categories.length ? (
        <div className="oka-thin-scroll flex gap-1.5 overflow-x-auto pb-0.5">
          <button
            type="button"
            onClick={() => setCategory("")}
            className={cn(
              "shrink-0 cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium",
              !category ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
            )}
          >
            全部
          </button>
          {categories.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setCategory(c)}
              className={cn(
                "shrink-0 cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium",
                category === c ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
              )}
            >
              {c}
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        {filtered.map((s) => {
          const editable = s.source !== "builtin" && s.source !== "system";
          const protectedCount = s.protectedPaths?.length ?? 0;
          return (
            <div key={s.id} className="flex items-center justify-between gap-2.5 rounded-2xl bg-[#ededee] px-4 py-3 dark:bg-muted">
              <button
                type="button"
                onClick={async () => {
                  const detail = await loadSkillDetail(s.id);
                  if (detail) setViewing(detail);
                }}
                className="min-w-0 flex-1 cursor-pointer text-left"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-sm font-semibold text-foreground">{s.title || s.name}</span>
                  {s.category ? (
                    <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">{s.category}</span>
                  ) : null}
                  {protectedCount > 0 ? (
                    <span
                      data-testid="skill-protected-badge"
                      title={`受保护路径：${s.protectedPaths!.join(", ")}`}
                      className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300"
                    >
                      <Icon name="shield" size={10} />
                      <span>保护 {protectedCount}</span>
                    </span>
                  ) : null}
                  {s.source ? (
                    <span className="text-[10px] text-muted-foreground">{s.source}</span>
                  ) : null}
                </div>
                <div className="truncate text-xs text-muted-foreground">{s.description}</div>
              </button>
              <Switch label={s.title || s.name} checked={s.enabled} onChange={() => void toggleSkill(s.id)} />
              {editable ? (
                <>
                  <Pill label="编辑" onClick={() => void openEdit(s.id)} />
                  <button
                    type="button"
                    aria-label={`删除 ${s.title || s.name}`}
                    onClick={() => void deleteSkill(s.id)}
                    className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-background hover:text-destructive"
                  >
                    <Icon name="trash" size={14} />
                  </button>
                </>
              ) : null}
            </div>
          );
        })}
        {!filtered.length ? (
          <p className="py-8 text-center text-xs text-muted-foreground">未找到匹配技能</p>
        ) : null}
      </div>

      {importOpen ? (
        <SkillImportModal onClose={() => setImportOpen(false)} onImported={refreshSkills} />
      ) : null}

      {viewing ? (
        <SkillDetailsView
          skill={viewing}
          onClose={() => setViewing(null)}
          onEdit={() => void openEdit(viewing.id)}
          onDelete={() => {
            const id = viewing.id;
            setViewing(null);
            void deleteSkill(id);
          }}
          onToggle={() => {
            setViewing((p) => (p ? { ...p, enabled: !p.enabled } : p));
            void toggleSkill(viewing.id);
          }}
        />
      ) : null}

      {editorOpen ? (
        <ModalShell label={editingId ? "编辑自定义技能" : "新建自定义技能"} onClose={() => setEditorOpen(false)} className="max-w-[540px]">
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">{editingId ? `编辑技能 · ${editingId}` : "新建自定义技能"}</h3>
            <RoundButton icon="close" label="关闭" onClick={() => setEditorOpen(false)} />
          </div>
          <div className="oka-thin-scroll flex max-h-[68dvh] flex-col gap-3 overflow-y-auto p-5">
            <input
              data-testid="skill-id-input"
              disabled={Boolean(editingId)}
              value={draftId}
              onChange={(e) => setDraftId(e.target.value)}
              placeholder="ID（英文/连字符）"
              className="h-9 rounded-xl bg-muted px-3 text-xs outline-none disabled:opacity-60"
            />
            <input
              data-testid="skill-name-input"
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              placeholder="技能名称"
              className="h-9 rounded-xl bg-muted px-3 text-xs outline-none"
            />
            <input
              data-testid="skill-desc-input"
              value={draftDesc}
              onChange={(e) => setDraftDesc(e.target.value)}
              placeholder="简短描述"
              className="h-9 rounded-xl bg-muted px-3 text-xs outline-none"
            />
            <label className="flex flex-col gap-1">
              <span className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                <Icon name="shield" size={11} />
                <span>受保护路径（逗号分隔，写入/修改这些路径需用户确认）</span>
              </span>
              <input
                data-testid="skill-protected-paths-input"
                value={draftProtected}
                onChange={(e) => setDraftProtected(e.target.value)}
                placeholder="例如：scripts/, config/prod.yaml, .env"
                className="h-9 rounded-xl bg-muted px-3 font-mono text-xs outline-none"
              />
            </label>
            <textarea
              data-testid="skill-md-input"
              value={draftMd}
              onChange={(e) => setDraftMd(e.target.value)}
              rows={6}
              placeholder="Markdown 执行手册…"
              className="rounded-xl bg-muted p-3 text-xs outline-none"
            />
          </div>
          <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
            <Pill label="取消" onClick={() => setEditorOpen(false)} />
            <Pill testId="skill-save-btn" primary label="保存" onClick={() => void saveSkill()} />
          </div>
        </ModalShell>
      ) : null}
    </div>
  );
}
