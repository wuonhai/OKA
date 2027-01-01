import React, { useEffect, useMemo, useState } from "react";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { cn, exportCsv, formatBytes, isSafeResourceUrl } from "../../lib/utils.ts";
import { chatStore } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { api, downloadArtifact, getConnectionVersion, selectThread } from "../../store/index.ts";
import { showToast, uiStore } from "../../store/uiStore.ts";
import type { Artifact, DocumentPreviewPayload } from "../../types/index.ts";
import { MarkdownContent } from "../chat/MarkdownContent.tsx";

const SHEET_PAGE_SIZE = 200;

export function PreviewModal({
  artifact,
  data,
  onClose,
  inline = false,
}: {
  artifact: Artifact;
  data: DocumentPreviewPayload;
  onClose: () => void;
  inline?: boolean;
}) {
  const viewportWidth = useStore(uiStore, (s) => s.viewportWidth);
  const splitOpen = useStore(uiStore, (s) => s.splitOpen);
  const [preview, setPreview] = useState<DocumentPreviewPayload>(data);
  const [sheetIdx, setSheetIdx] = useState<number>(data.sheet?.sheetIndex ?? 0);
  const [sheetOffset, setSheetOffset] = useState<number>(data.sheet?.offset ?? 0);
  const [sheetLoading, setSheetLoading] = useState(false);
  const [pageIdx, setPageIdx] = useState(0);
  const [mdView, setMdView] = useState<"rendered" | "source">("rendered");
  const [zoomPct, setZoomPct] = useState(100);

  useEffect(() => {
    setPreview(data);
    setSheetIdx(data.sheet?.sheetIndex ?? 0);
    setSheetOffset(data.sheet?.offset ?? 0);
    setPageIdx(0);
    setMdView("rendered");
    setZoomPct(100);
  }, [data]);

  const fileName = preview.title || artifact.title || "";
  const isDocx = /\.(docx?|doc)$/i.test(fileName);
  const sheetNamesFromPayload = preview.sheet?.sheetNames ?? preview.sheetNames ?? [];
  const sheets = preview.sheets?.length ? preview.sheets : preview.sheet ? [preview.sheet] : [];
  const activeSheet = preview.sheets?.length ? preview.sheets[sheetIdx] : preview.sheet;
  const pages = preview.pages ?? [];
  const activePage = pages[pageIdx];
  const mdContent = preview.markdown ?? preview.text;
  const htmlContent = preview.html ?? preview.text;

  const fullCopyText = useMemo(() => {
    if (preview.mode === "sheet_table" && activeSheet) {
      return [activeSheet.headers ?? [], ...(activeSheet.rows ?? [])]
        .map((row) => row.join("\t"))
        .join("\n");
    }
    if (preview.mode === "markdown") return mdContent ?? "";
    if (preview.mode === "html") return htmlContent ?? "";
    if (preview.mode === "pdf_pages") {
      return pages.length ? pages.map((p) => p.text ?? "").join("\n\n") : preview.text ?? "";
    }
    return preview.text ?? preview.markdown ?? "";
  }, [preview.mode, preview.text, preview.markdown, activeSheet, mdContent, htmlContent, pages]);

  const totalRows = preview.sheet?.totalRows ?? activeSheet?.rows?.length ?? 0;
  const loadedRows = activeSheet?.rows?.length ?? 0;
  const colCount = activeSheet?.headers?.length ?? activeSheet?.rows?.[0]?.length ?? 0;
  const lineCount =
    preview.text === undefined ? 0 : preview.text.length === 0 ? 0 : preview.text.split(/\r?\n/).length;

  const fetchSheetPage = async (idx: number, offset: number) => {
    setSheetIdx(idx);
    setSheetOffset(offset);
    if (preview.sheets?.length && !sheetNamesFromPayload.length && offset === 0) return;
    setSheetLoading(true);
    const ver = getConnectionVersion();
    try {
      const res = await api.previewArtifact(artifact.id, {
        sheetIndex: idx,
        offset,
        limit: SHEET_PAGE_SIZE,
      });
      if (ver !== getConnectionVersion()) return;
      if (res.ok && res.data) {
        setPreview(res.data);
        setSheetOffset(res.data.sheet?.offset ?? offset);
      } else if (!res.ok) {
        showToast(res.error || "加载工作表失败");
      }
    } finally {
      setSheetLoading(false);
    }
  };

  const tabLabels =
    sheetNamesFromPayload.length > 0
      ? sheetNamesFromPayload
      : sheets.map((s, idx) => s.name || `工作表 ${idx + 1}`);

  const canPaginateSheet = totalRows > SHEET_PAGE_SIZE || sheetOffset > 0;
  const hasPrevRows = sheetOffset > 0;
  const hasNextRows = sheetOffset + loadedRows < totalRows;
  const zoomSupported = preview.mode === "markdown" || preview.mode === "text" || preview.mode === "image" || preview.mode === "pdf_pages";

  const content = (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-foreground">{fileName}</h2>
          <p className="text-xs text-muted-foreground">{artifact.mime} · {formatBytes(artifact.size)}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {zoomSupported ? (
            <div className="mr-1 flex items-center gap-0.5 rounded-full bg-muted px-1 py-0.5">
              <RoundButton
                size={24}
                glyph={13}
                icon="zoomOut"
                label="缩小"
                disabled={zoomPct <= 60}
                onClick={() => setZoomPct((z) => Math.max(60, z - 20))}
              />
              <button
                type="button"
                onClick={() => setZoomPct(100)}
                className="min-w-[38px] cursor-pointer text-center font-mono text-[11px] text-foreground"
              >
                {zoomPct}%
              </button>
              <RoundButton
                size={24}
                glyph={13}
                icon="zoomIn"
                label="放大"
                disabled={zoomPct >= 200}
                onClick={() => setZoomPct((z) => Math.min(200, z + 20))}
              />
            </div>
          ) : null}
          {viewportWidth >= 980 ? (
            <Pill
              label={splitOpen && inline ? "全屏弹窗" : "分屏对话"}
              icon="sidebar"
              onClick={() => uiStore.setState((p) => ({ splitOpen: !p.splitOpen }))}
            />
          ) : null}
          {artifact.threadId ? (
            <Pill
              label="定位原消息"
              onClick={() => {
                selectThread(artifact.threadId!);
                if (artifact.messageId) chatStore.setState({ jumpMessageId: artifact.messageId });
                uiStore.setState({ route: "chat", preview: null, splitOpen: false });
              }}
            />
          ) : null}
          <Pill
            testId="preview-copy"
            icon="copy"
            label="复制全文"
            disabled={!fullCopyText}
            onClick={() => {
              void navigator.clipboard?.writeText(fullCopyText);
              showToast("已复制全文");
            }}
          />
          {preview.mode === "sheet_table" && activeSheet ? (
            <Pill
              testId="preview-export-csv"
              icon="table"
              label="导出 CSV"
              onClick={() =>
                exportCsv(
                  activeSheet.name || tabLabels[sheetIdx] || fileName || "table",
                  activeSheet.headers ?? [],
                  activeSheet.rows ?? [],
                )
              }
            />
          ) : null}
          <Pill
            primary
            testId="preview-download"
            icon="download"
            label="快速保存"
            onClick={() => void downloadArtifact(artifact)}
          />
          <RoundButton testId="preview-close" icon="close" label="关闭预览" onClick={onClose} />
        </div>
      </div>

      <div className="oka-thin-scroll flex min-h-0 flex-1 flex-col overflow-auto p-5">
        {preview.mode === "markdown" && mdContent !== undefined ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <span className="rounded-full bg-muted px-2.5 py-0.5 text-[11px] text-muted-foreground">
                {mdView === "rendered" ? "渲染视图" : "源码"}
              </span>
              <button
                type="button"
                data-testid="preview-md-toggle"
                onClick={() => setMdView((v) => (v === "rendered" ? "source" : "rendered"))}
                className="cursor-pointer rounded-full bg-muted px-3 py-1 text-xs font-medium text-foreground transition hover:bg-black/10 dark:hover:bg-white/15"
              >
                {mdView === "rendered" ? "查看源码" : "渲染视图"}
              </button>
            </div>
            <div style={zoomPct !== 100 ? { fontSize: `${zoomPct}%` } : undefined}>
              {mdView === "rendered" ? (
                <MarkdownContent text={mdContent} />
              ) : (
                <pre className="whitespace-pre-wrap break-words rounded-xl border border-border bg-muted/40 p-4 font-mono text-xs leading-relaxed text-foreground">
                  {mdContent}
                </pre>
              )}
            </div>
          </div>
        ) : (preview.mode === "text" || preview.mode === "download_only") && isDocx && preview.text !== undefined ? (
          <div
            data-testid="preview-docx-paper"
            style={zoomPct !== 100 ? { fontSize: `${zoomPct}%` } : undefined}
            className="mx-auto w-full max-w-[740px] rounded-2xl border border-border bg-background px-8 py-7 shadow-sm"
          >
            {preview.text
              .split(/\r?\n{2,}/)
              .filter((para) => para.length > 0)
              .map((para, idx) => (
                <p
                  key={idx}
                  className="mb-3 whitespace-pre-wrap break-words font-sans text-[14.5px] leading-[1.8] text-foreground last:mb-0"
                >
                  {para}
                </p>
              ))}
          </div>
        ) : preview.mode === "text" && preview.text !== undefined ? (
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center gap-2">
              <span
                data-testid="preview-txt-lines"
                className="rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground"
              >
                共 {lineCount} 行
              </span>
            </div>
            <pre
              style={zoomPct !== 100 ? { fontSize: `${Math.round(13 * (zoomPct / 100))}px` } : undefined}
              className="whitespace-pre-wrap break-words rounded-xl border border-border bg-muted/30 p-4 font-mono text-[13px] leading-[1.7] text-foreground"
            >
              {preview.text}
            </pre>
          </div>
        ) : preview.mode === "html" && htmlContent ? (
          <iframe
            title={fileName}
            sandbox=""
            srcDoc={htmlContent}
            className="h-full min-h-[420px] w-full rounded-xl border border-border bg-white"
          />
        ) : preview.mode === "image" && preview.imageUrl && isSafeResourceUrl(preview.imageUrl, true) ? (
          <div className="flex flex-1 items-center justify-center overflow-auto">
            <img
              src={preview.imageUrl}
              alt={fileName}
              style={zoomPct !== 100 ? { transform: `scale(${zoomPct / 100})`, transformOrigin: "center center" } : undefined}
              className="max-h-full max-w-full rounded-xl object-contain transition-transform duration-150"
            />
          </div>
        ) : preview.mode === "video" && preview.videoUrl && isSafeResourceUrl(preview.videoUrl, false) ? (
          <video src={preview.videoUrl} controls className="max-h-full w-full rounded-xl bg-black" />
        ) : preview.mode === "sheet_table" && activeSheet ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                data-testid="preview-sheet-stats"
                className="rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground"
              >
                共 {totalRows} 行 · {colCount} 列
                {canPaginateSheet ? ` · 显示 ${sheetOffset + 1}-${sheetOffset + loadedRows}` : ""}
                {sheetLoading ? " · 加载中…" : ""}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {canPaginateSheet ? (
                  <div className="flex items-center gap-1">
                    <Pill
                      label="上一页"
                      disabled={sheetLoading || !hasPrevRows}
                      onClick={() => void fetchSheetPage(sheetIdx, Math.max(0, sheetOffset - SHEET_PAGE_SIZE))}
                    />
                    <Pill
                      label="下一页"
                      disabled={sheetLoading || !hasNextRows}
                      onClick={() => void fetchSheetPage(sheetIdx, sheetOffset + SHEET_PAGE_SIZE)}
                    />
                  </div>
                ) : null}
                {tabLabels.length > 1 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {tabLabels.map((name, idx) => (
                      <button
                        key={`${name}-${idx}`}
                        type="button"
                        data-testid={`preview-sheet-tab-${idx}`}
                        onClick={() => void fetchSheetPage(idx, 0)}
                        className={cn(
                          "cursor-pointer rounded-full px-3 py-1 text-xs font-medium",
                          idx === sheetIdx ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
                        )}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="oka-thin-scroll overflow-x-auto rounded-xl border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-muted">
                  <tr>
                    {(activeSheet.headers ?? []).map((h, i) => (
                      <th key={i} className="whitespace-nowrap border-b border-border px-3 py-2 font-semibold">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(activeSheet.rows ?? []).map((r, ri) => (
                    <tr key={ri} className="border-b border-border/60 last:border-b-0">
                      {r.map((c, ci) => (
                        <td key={ci} className="whitespace-nowrap px-3 py-1.5">{c}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : preview.mode === "pdf_pages" && activePage ? (
          <div className="flex flex-1 flex-col gap-3">
            <div className="flex items-center justify-center gap-3">
              <Pill label="上一页" disabled={pageIdx <= 0} onClick={() => setPageIdx((p) => p - 1)} />
              <span className="text-xs text-muted-foreground">{pageIdx + 1} / {pages.length}</span>
              <Pill label="下一页" disabled={pageIdx >= pages.length - 1} onClick={() => setPageIdx((p) => p + 1)} />
            </div>
            {activePage.imageUrl && isSafeResourceUrl(activePage.imageUrl, true) ? (
              <img
                src={activePage.imageUrl}
                alt={`第 ${activePage.page} 页`}
                style={zoomPct !== 100 ? { transform: `scale(${zoomPct / 100})`, transformOrigin: "top center" } : undefined}
                className="mx-auto max-h-[60dvh] rounded-xl border border-border transition-transform duration-150"
              />
            ) : (
              <div
                style={zoomPct !== 100 ? { fontSize: `${zoomPct}%` } : undefined}
                className="whitespace-pre-wrap rounded-xl border border-border bg-muted/40 p-4 text-sm leading-relaxed"
              >
                {activePage.text || "（空白页）"}
              </div>
            )}
          </div>
        ) : preview.mode === "pdf_pages" && preview.text !== undefined ? (
          <pre
            style={zoomPct !== 100 ? { fontSize: `${zoomPct}%` } : undefined}
            className="whitespace-pre-wrap break-words rounded-xl border border-border bg-muted/40 p-4 font-sans text-sm leading-relaxed text-foreground"
          >
            {preview.text}
          </pre>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center text-muted-foreground">
            <p className="text-sm">该文件暂不支持在线预览，请下载查看。</p>
            <Pill primary icon="download" label="快速保存" onClick={() => void downloadArtifact(artifact)} />
          </div>
        )}
      </div>
    </div>
  );

  if (inline) {
    return <div data-testid="preview-inline-pane" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">{content}</div>;
  }

  return (
    <ModalShell testId="preview-modal" label={fileName} onClose={onClose} className="h-[86dvh] max-w-[920px]">
      {content}
    </ModalShell>
  );
}
