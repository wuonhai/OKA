import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Pill } from "../../design/controls.tsx";
import { cn, isSafeResourceUrl } from "../../lib/utils.ts";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PageSize {
  width: number;
  height: number;
}

function isCancelledError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "RenderingCancelledException" || name === "AbortException";
}

function PdfPageCard({
  doc,
  pageNumber,
  renderScale,
  baseSize,
  rootRef,
  nearVisible,
  onActualSize,
  registerRef,
}: {
  doc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  renderScale: number;
  baseSize: PageSize;
  rootRef: React.RefObject<HTMLDivElement | null>;
  nearVisible: boolean;
  onActualSize: (pageNumber: number, size: PageSize) => void;
  registerRef: (pageNumber: number, el: HTMLDivElement | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const [renderedKey, setRenderedKey] = useState<string>("");
  const [renderFailed, setRenderFailed] = useState(false);

  const cssWidth = Math.max(120, Math.round(baseSize.width * renderScale));
  const cssHeight = Math.max(160, Math.round(baseSize.height * renderScale));
  const targetKey = `${pageNumber}@${renderScale.toFixed(3)}`;

  useEffect(() => {
    const canvas = canvasRef.current;
    const textDiv = textLayerRef.current;
    if (!nearVisible) {
      // Release backing store memory for pages far from the viewport
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (textDiv) {
        textDiv.innerHTML = "";
      }
      setRenderedKey("");
      return;
    }

    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let textLayer: pdfjsLib.TextLayer | null = null;

    const run = async () => {
      try {
        setRenderFailed(false);
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;

        const naturalVp = page.getViewport({ scale: 1 });
        if (
          Math.abs(naturalVp.width - baseSize.width) > 1 ||
          Math.abs(naturalVp.height - baseSize.height) > 1
        ) {
          onActualSize(pageNumber, { width: naturalVp.width, height: naturalVp.height });
        }

        const vp = page.getViewport({ scale: renderScale });
        const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
        const c = canvasRef.current;
        if (!c || cancelled) return;
        const ctx = c.getContext("2d");
        if (!ctx) {
          setRenderFailed(true);
          return;
        }

        c.width = Math.max(1, Math.floor(vp.width * dpr));
        c.height = Math.max(1, Math.floor(vp.height * dpr));
        c.style.width = `${Math.floor(vp.width)}px`;
        c.style.height = `${Math.floor(vp.height)}px`;

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, vp.width, vp.height);

        renderTask = page.render({
          canvasContext: ctx,
          viewport: vp,
        });
        await renderTask.promise;
        if (cancelled) return;

        setRenderedKey(targetKey);

        const tlEl = textLayerRef.current;
        if (tlEl) {
          tlEl.innerHTML = "";
          tlEl.style.setProperty("--scale-factor", String(vp.scale));
          const textContent = await page.getTextContent();
          if (cancelled) return;
          textLayer = new pdfjsLib.TextLayer({
            textContentSource: textContent,
            container: tlEl,
            viewport: vp,
          });
          await textLayer.render();
        }
      } catch (err) {
        if (cancelled || isCancelledError(err)) return;
        setRenderFailed(true);
      }
    };

    void run();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // ignore cancel races
      }
      try {
        textLayer?.cancel();
      } catch {
        // ignore cancel races
      }
    };
  }, [doc, pageNumber, renderScale, nearVisible, targetKey, rootRef]);

  const setCardEl = useCallback(
    (el: HTMLDivElement | null) => {
      registerRef(pageNumber, el);
    },
    [pageNumber, registerRef],
  );

  return (
    <div
      ref={setCardEl}
      data-pdf-page={pageNumber}
      style={{ width: cssWidth, height: cssHeight }}
      className="relative mx-auto shrink-0 overflow-hidden rounded-lg bg-white shadow-md ring-1 ring-black/8"
    >
      <canvas ref={canvasRef} className="block h-full w-full" />
      <div ref={textLayerRef} className="oka-pdf-text-layer" />
      {renderedKey !== targetKey && !renderFailed ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-neutral-400">
          第 {pageNumber} 页
        </div>
      ) : null}
      {renderFailed ? (
        <div className="absolute inset-0 flex items-center justify-center bg-white/95 text-xs text-neutral-500">
          第 {pageNumber} 页渲染失败
        </div>
      ) : null}
    </div>
  );
}

export function PdfViewer({
  pdfUrl,
  title,
  zoomPct,
  hasTextFallback,
  jumpRequest,
  onNumPages,
  onPageChange,
  onSwitchToText,
}: {
  pdfUrl: string;
  title: string;
  zoomPct: number;
  hasTextFallback: boolean;
  jumpRequest: { page: number; seq: number } | null;
  onNumPages: (count: number) => void;
  onPageChange: (page: number) => void;
  onSwitchToText: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const ratiosRef = useRef<Map<number, number>>(new Map());

  const [doc, setDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [defaultSize, setDefaultSize] = useState<PageSize>({ width: 595, height: 842 });
  const [pageSizes, setPageSizes] = useState<Record<number, PageSize>>({});
  const [containerWidth, setContainerWidth] = useState(800);
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nativeFallback, setNativeFallback] = useState(false);

  const safeUrl = isSafeResourceUrl(pdfUrl, false);

  // Measure container width with ResizeObserver for crisp fit-to-width rendering
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.floor(el.clientWidth);
      if (w > 0) setContainerWidth(w);
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Load PDF document via offline local assets (no external CDN)
  useEffect(() => {
    if (!safeUrl) {
      setError("PDF 链接无效或不受信任");
      setLoading(false);
      return;
    }

    let cancelled = false;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;
    setLoading(true);
    setError(null);
    setNativeFallback(false);
    setDoc(null);
    setNumPages(0);
    setPageSizes({});
    setVisiblePages(new Set([1, 2]));
    ratiosRef.current.clear();

    const loadingTask = pdfjsLib.getDocument({
      url: pdfUrl,
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
    });

    loadingTask.promise
      .then(async (pdf) => {
        if (cancelled) {
          void pdf.destroy();
          return;
        }
        loadedDoc = pdf;
        const firstPage = await pdf.getPage(1);
        if (cancelled) {
          void pdf.destroy();
          return;
        }
        const vp = firstPage.getViewport({ scale: 1 });
        setDefaultSize({ width: vp.width || 595, height: vp.height || 842 });
        setDoc(pdf);
        setNumPages(pdf.numPages);
        onNumPages(pdf.numPages);
        onPageChange(1);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled || isCancelledError(err)) return;
        setError(err instanceof Error ? err.message : "PDF 加载失败");
        setLoading(false);
      });

    return () => {
      cancelled = true;
      void loadingTask.destroy();
      if (loadedDoc) void loadedDoc.destroy();
    };
  }, [pdfUrl, safeUrl]);

  // Observe visible + nearby pages (600px margin) for virtualized rendering
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !doc || numPages <= 0) return;

    if (typeof IntersectionObserver === "undefined") {
      setVisiblePages(new Set([1, 2, 3].filter((n) => n <= numPages)));
      return;
    }

    const renderObserver = new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const p = Number((entry.target as HTMLElement).dataset.pdfPage);
            if (!p) continue;
            if (entry.isIntersecting) {
              if (!next.has(p)) {
                next.add(p);
                changed = true;
              }
            } else if (next.has(p)) {
              next.delete(p);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { root, rootMargin: "600px 0px", threshold: 0 },
    );

    const activePageObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const p = Number((entry.target as HTMLElement).dataset.pdfPage);
          if (!p) continue;
          if (entry.isIntersecting) {
            ratiosRef.current.set(p, entry.intersectionRatio);
          } else {
            ratiosRef.current.delete(p);
          }
        }
        let bestPage = 0;
        let bestRatio = -1;
        ratiosRef.current.forEach((ratio, p) => {
          if (ratio > bestRatio || (ratio === bestRatio && p < bestPage)) {
            bestRatio = ratio;
            bestPage = p;
          }
        });
        if (bestPage > 0) onPageChange(bestPage);
      },
      { root, threshold: [0, 0.15, 0.35, 0.6, 0.85] },
    );

    pageRefs.current.forEach((el) => {
      renderObserver.observe(el);
      activePageObserver.observe(el);
    });

    return () => {
      renderObserver.disconnect();
      activePageObserver.disconnect();
    };
  }, [doc, numPages, onPageChange]);

  // Smooth jump to requested page
  useEffect(() => {
    if (!jumpRequest || !numPages) return;
    const clamped = Math.max(1, Math.min(numPages, jumpRequest.page));
    const el = pageRefs.current.get(clamped);
    if (el) {
      setVisiblePages((prev) => {
        const next = new Set(prev);
        for (let p = Math.max(1, clamped - 1); p <= Math.min(numPages, clamped + 1); p++) {
          next.add(p);
        }
        return next;
      });
      el.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
  }, [jumpRequest, numPages]);

  const registerRef = useCallback((pageNumber: number, el: HTMLDivElement | null) => {
    if (el) pageRefs.current.set(pageNumber, el);
    else pageRefs.current.delete(pageNumber);
  }, []);

  const handleActualSize = useCallback((pageNumber: number, size: PageSize) => {
    setPageSizes((prev) => {
      const existing = prev[pageNumber];
      if (existing && Math.abs(existing.width - size.width) <= 1 && Math.abs(existing.height - size.height) <= 1) {
        return prev;
      }
      return { ...prev, [pageNumber]: size };
    });
  }, []);

  const fitWidth = Math.max(260, Math.min(containerWidth - 48, 920));
  const fitScale = fitWidth / (defaultSize.width || 595);
  const renderScale = Math.max(0.35, fitScale * (zoomPct / 100));

  if (nativeFallback && safeUrl) {
    return (
      <div data-testid="pdf-native-fallback" className="flex h-full min-h-[420px] flex-1 flex-col bg-muted/45">
        <iframe title={title} src={pdfUrl} className="h-full min-h-[420px] w-full flex-1 border-0 bg-white" />
      </div>
    );
  }

  if (error) {
    return (
      <div
        data-testid="pdf-viewer-error"
        className="flex flex-1 flex-col items-center justify-center gap-3 bg-muted/45 px-6 py-10 text-center"
      >
        <p className="text-sm font-medium text-foreground">矢量渲染暂时不可用</p>
        <p className="max-w-md text-xs text-muted-foreground">{error}</p>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          {safeUrl ? (
            <Pill primary label="浏览器原生预览" onClick={() => setNativeFallback(true)} />
          ) : null}
          {hasTextFallback ? <Pill label="切换提取文本" onClick={onSwitchToText} /> : null}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      data-testid="pdf-viewer-stage"
      className={cn(
        "oka-thin-scroll flex min-h-0 flex-1 flex-col overflow-auto bg-muted/45 px-4 py-6 dark:bg-black/35",
      )}
    >
      {loading ? (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          正在加载 PDF 原版页面…
        </div>
      ) : doc ? (
        <div className="flex w-fit min-w-full flex-col gap-5 pb-4">
          {Array.from({ length: numPages }, (_, i) => {
            const pageNumber = i + 1;
            return (
              <PdfPageCard
                key={pageNumber}
                doc={doc}
                pageNumber={pageNumber}
                renderScale={renderScale}
                baseSize={pageSizes[pageNumber] ?? defaultSize}
                rootRef={scrollRef}
                nearVisible={visiblePages.has(pageNumber)}
                onActualSize={handleActualSize}
                registerRef={registerRef}
              />
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export default PdfViewer;
