import React, { useMemo, useState } from "react";
import { ModalShell, Pill, RoundButton, Switch } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { useStore } from "../../store/createStore.ts";
import { deleteSkill, loadSkillDetail, toggleSkill, upsertSkill } from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast } from "../../store/uiStore.ts";
import type { SkillDetailView } from "../../types/index.ts";
import { MarkdownContent } from "../chat/MarkdownContent.tsx";

export function SkillsSection() {
  const settings = useStore(settingsStore);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [viewing, setViewing] = useState<SkillDetailView | null>(null);
  const [creating, setCreating] = useState(false);
  const [draftId, setDraftId] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftDesc, setDraftDesc] = useState("");
  const [draftMd, setDraftMd] = useState("");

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
      if (query && !(s.title ?? "").toLowerCase().includes(query) && !s.name.toLowerCase().includes(query) && !s.id.toLowerCase().includes(query) && !s.description.toLowerCase().includes(query)) return false;
      return true;
    });
  }, [settings.skills, q, category]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">技能库（{settings.skills.length} 项）</h3>
          <p className="text-xs text-muted-foreground">内置系统技能与自定义工作流技能</p>
        </div>
        <Pill primary icon="plus" label="新建技能" onClick={() => setCreating(true)} />
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 rounded-xl bg-[#ededee] px-3 py-1.5 dark:bg-muted">
          <Icon name="search" size={14} className="text-muted-foreground" />
          <input
            data-testid="skills-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索技能名称或描述…"
            className="h-7 flex-1 bg-transparent text-xs text-foreground outline-none"
          />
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
      </div>

      <div className="flex flex-col gap-2">
        {filtered.map((s) => (
          <div key={s.id} className="flex items-center justify-between gap-3 rounded-2xl bg-[#ededee] px-4 py-3 dark:bg-muted">
            <button
              type="button"
              onClick={async () => {
                const detail = await loadSkillDetail(s.id);
                if (detail) setViewing(detail);
              }}
              className="min-w-0 flex-1 cursor-pointer text-left"
            >
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold text-foreground">{s.title || s.name}</span>
                {s.category ? (
                  <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">{s.category}</span>
                ) : null}
                {s.source ? (
                  <span className="text-[10px] text-muted-foreground">{s.source}</span>
                ) : null}
              </div>
              <div className="truncate text-xs text-muted-foreground">{s.description}</div>
            </button>
            <Switch label={s.title || s.name} checked={s.enabled} onChange={() => void toggleSkill(s.id)} />
            {s.source !== "builtin" && s.source !== "system" ? (
              <button
                type="button"
                aria-label={`删除 ${s.title || s.name}`}
                onClick={() => void deleteSkill(s.id)}
                className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-background hover:text-destructive"
              >
                <Icon name="trash" size={14} />
              </button>
            ) : null}
          </div>
        ))}
        {!filtered.length ? (
          <p className="py-8 text-center text-xs text-muted-foreground">未找到匹配技能</p>
        ) : null}
      </div>

      {viewing ? (
        <ModalShell label={viewing.title || viewing.name} onClose={() => setViewing(null)} className="h-[78dvh] max-w-[700px]">
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <div>
              <h3 className="text-sm font-semibold text-foreground">{viewing.title || viewing.name}</h3>
              <p className="text-xs text-muted-foreground">{viewing.id} · {viewing.category}</p>
            </div>
            <RoundButton icon="close" label="关闭" onClick={() => setViewing(null)} />
          </div>
          <div className="oka-thin-scroll min-h-0 flex-1 overflow-y-auto p-5">
            <MarkdownContent text={viewing.manualMarkdown || viewing.description || "无详细说明"} />
          </div>
        </ModalShell>
      ) : null}

      {creating ? (
        <ModalShell label="新建自定义技能" onClose={() => setCreating(false)} className="max-w-[520px]">
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="text-sm font-semibold text-foreground">新建自定义技能</h3>
            <RoundButton icon="close" label="关闭" onClick={() => setCreating(false)} />
          </div>
          <div className="flex flex-col gap-3 p-5">
            <input value={draftId} onChange={(e) => setDraftId(e.target.value)} placeholder="ID（英文/连字符）" className="h-9 rounded-xl bg-muted px-3 text-xs outline-none" />
            <input value={draftName} onChange={(e) => setDraftName(e.target.value)} placeholder="技能名称" className="h-9 rounded-xl bg-muted px-3 text-xs outline-none" />
            <input value={draftDesc} onChange={(e) => setDraftDesc(e.target.value)} placeholder="简短描述" className="h-9 rounded-xl bg-muted px-3 text-xs outline-none" />
            <textarea value={draftMd} onChange={(e) => setDraftMd(e.target.value)} rows={6} placeholder="Markdown 执行手册…" className="rounded-xl bg-muted p-3 text-xs outline-none" />
          </div>
          <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
            <Pill label="取消" onClick={() => setCreating(false)} />
            <Pill
              primary
              label="保存"
              onClick={async () => {
                const slug = draftId.trim().toLowerCase();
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
                const ok = await upsertSkill({
                  id: slug,
                  name: slug,
                  title,
                  description,
                  category: "custom",
                  includeInPrompt: true,
                  manualMarkdown: draftMd,
                  enabled: true,
                });
                if (ok) {
                  setCreating(false);
                  setDraftId("");
                  setDraftName("");
                  setDraftDesc("");
                  setDraftMd("");
                  showToast("技能已创建");
                }
              }}
            />
          </div>
        </ModalShell>
      ) : null}
    </div>
  );
}
