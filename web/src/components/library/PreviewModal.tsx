import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ModalShell, Pill, RoundButton } from "../../design/controls.tsx";
import { cn, exportCsv, formatBytes, isSafeResourceUrl } from "../../lib/utils.ts";
import { chatStore } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import { api, downloadArtifact, getConnectionVersion, selectThread } from "../../store/index.ts";
import { showToast, uiStore } from "../../store/uiStore.ts";
import type { Artifact, DocumentPreviewPayload } from "../../types/index.ts";
import { MarkdownContent } from "../chat/MarkdownContent.tsx";

const PdfViewer = lazy(() => import("./PdfViewer.tsx"));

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

  const initialHasPdfUrl = Boolean(data.pdfUrl && isSafeResourceUrl(data.pdfUrl, false));
  const [pdfMode, setPdfMode] = useState<"visual" | "text">(initialHasPdfUrl ? "visual" : "text");
  const [pdfNumPages, setPdfNumPages] = useState<number>(data.pages?.length ?? 0);
  const [pdfCurrentPage, setPdfCurrentPage] = useState(1);
  const [pdfPageInput, setPdfPageInput] = useState("1");
  const [pdfJumpRequest, setPdfJumpRequest] = useState<{ page: number; seq: number } | null>(null);
  const jumpSeqRef = useRef(0);
  const sheetRequest = useRef(0);

  useEffect(() => {
    const hasPdf = Boolean(data.pdfUrl && isSafeResourceUrl(data.pdfUrl, false));
    setSheetLoading(false);
    setPreview(data);
    setSheetIdx(data.sheet?.sheetIndex ?? 0);
    setSheetOffset(data.sheet?.offset ?? 0);
    setPageIdx(0);
    setMdView("rendered");
    setZoomPct(100);
    setPdfMode(hasPdf ? "visual" : "text");
    setPdfNumPages(data.pages?.length ?? 0);
    setPdfCurrentPage(1);
    setPdfPageInput("1");
    setPdfJumpRequest(null);
    return () => { sheetRequest.current++; };
  }, [data, artifact.id]);

  const fileName = preview.title || artifact.title || "";
  const isDocx = /\.(docx?|doc)$/i.test(fileName);
  const isPdf = preview.mode === "pdf_pages";
  const hasSafePdfUrl = Boolean(preview.pdfUrl && isSafeResourceUrl(preview.pdfUrl, false));
  const sheetNamesFromPayload = preview.sheet?.sheetNames ?? preview.sheetNames ?? [];
  const sheets = preview.sheets?.length ? preview.sheets : preview.sheet ? [preview.sheet] : [];
  const activeSheet = preview.sheet ?? sheets[sheetIdx];
  const pages = preview.pages ?? [];
  const activePage = pages[pageIdx];
  const mdContent = preview.markdown ?? preview.text;
  const htmlContent = preview.html ?? preview.text;
  const hasTextFallback = pages.length > 0 || preview.text !== undefined;

  const totalPdfPages = pdfNumPages || pages.length;

  const jumpToPdfPage = useCallback(
    (target: number) => {
      if (!totalPdfPages) return;
      const clamped = Math.max(1, Math.min(totalPdfPages, Math.round(target)));
      setPdfCurrentPage(clamped);
      setPdfPageInput(String(clamped));
      jumpSeqRef.current += 1;
      setPdfJumpRequest({ page: clamped, seq: jumpSeqRef.current });
    },
    [totalPdfPages],
  );

  const handlePdfPageSync = useCallback((page: number) => {
    setPdfCurrentPage(page);
    setPdfPageInput(String(page));
  }, []);

  const handlePdfNumPages = useCallback((count: number) => {
    setPdfNumPages(count);
  }, []);

  // Keyboard page turning for PDF previews when focus is not inside an editable input
  useEffect(() => {
    if (!isPdf) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "PageUp") {
        if (pdfMode === "visual" && hasSafePdfUrl) {
          if (pdfCurrentPage > 1) {
            e.preventDefault();
            jumpToPdfPage(pdfCurrentPage - 1);
          }
        } else if (pages.length && pageIdx > 0) {
          e.preventDefault();
          setPageIdx((p) => Math.max(0, p - 1));
        }
      } else if (e.key === "ArrowRight" || e.key === "PageDown") {
        if (pdfMode === "visual" && hasSafePdfUrl) {
          if (totalPdfPages && pdfCurrentPage < totalPdfPages) {
            e.preventDefault();
            jumpToPdfPage(pdfCurrentPage + 1);
          }
        } else if (pages.length && pageIdx < pages.length - 1) {
          e.preventDefault();
          setPageIdx((p) => Math.min(pages.length - 1, p + 1));
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isPdf, pdfMode, hasSafePdfUrl, pdfCurrentPage, totalPdfPages, pages.length, pageIdx, jumpToPdfPage]);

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
  const colCount = (activeSheet?.rows ?? []).reduce((n, row) => Math.max(n, row.length), activeSheet?.headers?.length ?? 0);
  const lineCount =
    preview.text === undefined ? 0 : preview.text.length === 0 ? 0 : preview.text.split(/\r?\n/).length;

  const fetchSheetPage = async (idx: number, offset: number) => {
    const request = ++sheetRequest.current;
    if (!preview.sheet && preview.sheets?.[idx] && offset === 0) {
      setSheetIdx(idx);
      setSheetOffset(0);
      setSheetLoading(false);
      return;
    }
    setSheetLoading(true);
    const ver = getConnectionVersion();
    try {
      const res = await api.previewArtifact(artifact.id, {
        sheetIndex: idx,
        offset,
        limit: SHEET_PAGE_SIZE,
      });
      if (request !== sheetRequest.current || ver !== getConnectionVersion()) return;
      if (res.ok && res.data && (res.data.sheet || res.data.sheets?.[idx])) {
        setSheetIdx(res.data.sheet?.sheetIndex ?? idx);
        setPreview(res.data);
        setSheetOffset(res.data.sheet?.offset ?? offset);
      } else {
        showToast(res.ok ? "工作表不可用，请下载原件查看" : res.error || "加载工作表失败");
      }
    } catch {
      if (request === sheetRequest.current) showToast("加载工作表失败，请重试");
    } finally {
      if (request === sheetRequest.current) setSheetLoading(false);
    }
  };

  const tabLabels =
    sheetNamesFromPayload.length > 0
      ? sheetNamesFromPayload
      : sheets.map((s, idx) => s.name || `工作表 ${idx + 1}`);

  const hasPrevRows = sheetOffset > 0;
  const hasNextRows = loadedRows > 0 && (preview.sheet?.hasMore || sheetOffset + loadedRows < totalRows);
  const canPaginateSheet = hasPrevRows || hasNextRows;
  const zoomSupported =
    preview.mode === "markdown" ||
    preview.mode === "text" ||
    preview.mode === "image" ||
    preview.mode === "pdf_pages";

  const showPdfVisual = isPdf && pdfMode === "visual" && hasSafePdfUrl;

  const content = (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-card">
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 sm:px-5 sm:py-3.5",
          !inline && "md:flex-nowrap",
        )}
      >
        <div className="order-1 min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-foreground">{fileName}</h2>
          <p className="truncate text-xs text-muted-foreground tabular-nums">
            {artifact.mime} · {formatBytes(artifact.size)}
          </p>
        </div>
        <div
          className={cn(
            "order-3 flex w-full min-w-0 flex-wrap items-center gap-1.5",
            !inline && "md:order-2 md:w-auto md:justify-end",
          )}
        >
          {zoomSupported ? (
            <div className="mr-0.5 flex items-center gap-0.5 rounded-full bg-muted px-1 py-0.5">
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
                className="min-w-[38px] cursor-pointer text-center font-mono text-[11px] text-foreground tabular-nums"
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
              testId="preview-split-toggle"
              label={splitOpen && inline ? "全屏弹窗" : "分屏对话"}
              icon="sidebar"
              onClick={() => {
                if (splitOpen && inline) {
                  uiStore.setState({ splitOpen: false });
                } else {
                  uiStore.setState({ route: "chat", splitOpen: true });
                }
              }}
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
            label={activeSheet ? "复制当前页" : "复制全文"}
            disabled={!fullCopyText}
            onClick={() => {
              void navigator.clipboard?.writeText(fullCopyText);
              showToast(activeSheet ? "已复制当前页" : "已复制全文");
            }}
          />
          {preview.mode === "sheet_table" && activeSheet ? (
            <Pill
              testId="preview-export-csv"
              icon="table"
              label="导出当前页 CSV"
              disabled={sheetLoading}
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
        </div>
        <RoundButton
          testId="preview-close"
          icon="close"
          label="关闭预览"
          className="order-2 shrink-0 md:order-3"
          onClick={onClose}
        />
      </div>

      {isPdf ? (
        <div
          data-testid="pdf-toolbar"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-4 py-2"
        >
          <div className="inline-flex rounded-full bg-muted p-0.5 text-xs font-medium">
            <button
              type="button"
              data-testid="pdf-mode-visual"
              disabled={!hasSafePdfUrl}
              onClick={() => setPdfMode("visual")}
              className={cn(
                "cursor-pointer rounded-full px-3 py-1 transition disabled:cursor-not-allowed disabled:opacity-45",
                pdfMode === "visual" && hasSafePdfUrl
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              原版视图
            </button>
            <button
              type="button"
              data-testid="pdf-mode-text"
              disabled={!hasTextFallback}
              title={!hasTextFallback ? "此文件无可用文本层" : undefined}
              onClick={() => setPdfMode("text")}
              className={cn(
                "cursor-pointer rounded-full px-3 py-1 transition",
                pdfMode === "text" || !hasSafePdfUrl
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              提取文本
            </button>
          </div>

          {showPdfVisual ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Pill
                label="上一页"
                disabled={pdfCurrentPage <= 1}
                onClick={() => jumpToPdfPage(pdfCurrentPage - 1)}
              />
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const parsed = parseInt(pdfPageInput, 10);
                  if (Number.isFinite(parsed)) {
                    jumpToPdfPage(parsed);
                  } else {
                    setPdfPageInput(String(pdfCurrentPage));
                  }
                }}
                className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums"
              >
                <input
                  data-testid="pdf-page-input"
                  aria-label="当前页码"
                  inputMode="numeric"
                  value={pdfPageInput}
                  onChange={(e) => setPdfPageInput(e.target.value)}
                  onBlur={() => {
                    const parsed = parseInt(pdfPageInput, 10);
                    if (Number.isFinite(parsed) && totalPdfPages > 0) {
                      const clamped = Math.max(1, Math.min(totalPdfPages, parsed));
                      setPdfPageInput(String(clamped));
                    } else {
                      setPdfPageInput(String(pdfCurrentPage));
                    }
                  }}
                  className="h-7 w-12 rounded-lg border border-border bg-background px-1.5 text-center font-mono text-xs text-foreground outline-none focus:border-primary"
                />
                <span>/ {totalPdfPages || "-"}</span>
              </form>
              <Pill
                label="下一页"
                disabled={!totalPdfPages || pdfCurrentPage >= totalPdfPages}
                onClick={() => jumpToPdfPage(pdfCurrentPage + 1)}
              />
              <Pill
                label="适合宽度"
                onClick={() => setZoomPct(100)}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        className={cn(
          "oka-thin-scroll flex min-h-0 flex-1 flex-col overflow-auto",
          showPdfVisual ? "p-0" : "p-5",
        )}
      >
        {preview.reason && <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{preview.reason}</p>}
        {showPdfVisual && preview.pdfUrl ? (
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center bg-muted/45 text-xs text-muted-foreground">
                正在初始化 PDF 矢量引擎…
              </div>
            }
          >
            <PdfViewer
              pdfUrl={preview.pdfUrl}
              title={fileName}
              zoomPct={zoomPct}
              hasTextFallback={hasTextFallback}
              jumpRequest={pdfJumpRequest}
              onNumPages={handlePdfNumPages}
              onPageChange={handlePdfPageSync}
              onSwitchToText={() => setPdfMode("text")}
            />
          </Suspense>
        ) : preview.mode === "markdown" && mdContent !== undefined ? (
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
            <MarkdownContent text={preview.text} />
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
                {preview.sheet?.hasMore ? "至少 " : "共 "}{totalRows} 行 · {colCount} 列
                {canPaginateSheet && loadedRows ? ` · 显示 ${sheetOffset + 1}-${sheetOffset + loadedRows}` : ""}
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
                      onClick={() => void fetchSheetPage(sheetIdx, sheetOffset + loadedRows)}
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
                    {Array.from({length: colCount}, (_, i) => activeSheet.headers?.[i] ?? "列 " + (i + 1)).map((h, i) => (
                      <th key={i} className="whitespace-nowrap border-b border-border px-3 py-2 font-semibold">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {!loadedRows && <tr><td className="p-5 text-center text-muted-foreground" colSpan={Math.max(1, colCount)}>此工作表暂无数据</td></tr>}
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
              <span className="text-xs text-muted-foreground tabular-nums">
                {pageIdx + 1} / {pages.length}
              </span>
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
    <ModalShell
      testId="preview-modal"
      label={fileName}
      onClose={onClose}
      className={isPdf ? "h-[88dvh] max-w-[1040px]" : "h-[86dvh] max-w-[920px]"}
    >
      {content}
    </ModalShell>
  );
}
