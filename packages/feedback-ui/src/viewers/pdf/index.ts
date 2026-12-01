import type {
  Geometry2D,
  NormRect,
  PdfPageHighlight,
  ThreadId,
  ViewportInfo,
} from "@agent-feedback/protocol";
import type {
  DraftAnchorInput,
  ViewerDescriptor,
  ViewerFactory,
  ViewerInstance,
  ViewerProps,
} from "@agent-feedback/protocol";
import {
  clamp01,
  clampGeometry2D,
  clampNormRect,
  computeContextCropPixelRegion,
  computeCropPixelRegion,
  geometryAnchorPoint,
  isSignificantDrag,
  pointFromClientCoords,
  rectFromDragPoints,
} from "../../core/spatial.js";
import { createIcon } from "../../icons.js";
import { clearChildren, el, focusNoScroll, svgEl } from "../../ui/dom.js";
import { markerSlug } from "../../ui/format.js";
import {
  attachCardDragBehavior,
  copyTextToClipboard,
  openContextMenu,
  type PopoverAnchorCoords,
  type PopoverDragOffset,
  positionFloatingPopover,
} from "../../ui/popover.js";
import {
  computeLocalReviewPosition,
  type ExtendedViewerCallbacks,
  getEffectiveSelector,
  renderCommentComposer,
  renderThreadCard,
} from "../inline-widgets.js";

type PdfJsModule = typeof import("pdfjs-dist");
type PdfDocumentProxy = import("pdfjs-dist").PDFDocumentProxy;
type RenderTask = import("pdfjs-dist").RenderTask;

interface RenderedPdfPage {
  pageNum: number;
  wrapper: HTMLElement;
  canvas: HTMLCanvasElement;
  textHighlightSvg: SVGSVGElement;
  textLayerEl: HTMLElement;
  overlaySvg: SVGSVGElement;
  tagsLayer: HTMLElement;
  viewportInfo: ViewportInfo;
  widthPx: number;
  heightPx: number;
  plainText: string;
}

export function computePdfFitScale(
  paneWidthPx: number,
  basePageWidthPx: number
): number {
  const safePane = Math.max(200, paneWidthPx);
  const safePage = Math.max(100, basePageWidthPx);
  const raw = (safePane - 24) / safePage;
  return Math.max(0.4, Math.min(3.0, Number(raw.toFixed(2))));
}

export function computeZoomPreservedScrollTop(params: {
  prevScrollTop: number;
  prevScrollHeight: number;
  nextScrollHeight: number;
  prevScale: number;
  nextScale: number;
}): number {
  const {
    prevScrollTop,
    prevScrollHeight,
    nextScrollHeight,
    prevScale,
    nextScale,
  } = params;
  if (prevScrollTop <= 0) return 0;
  if (prevScrollHeight > 0 && nextScrollHeight > 0) {
    return Math.max(0, (prevScrollTop / prevScrollHeight) * nextScrollHeight);
  }
  const ratio = prevScale > 0 ? nextScale / prevScale : 1;
  return Math.max(0, prevScrollTop * ratio);
}

export function computePdfHighlightScrollTop(params: {
  pageTopInScroll: number;
  pageHeight: number;
  normCenterY: number;
  viewportHeight: number;
}): number {
  const targetY =
    params.pageTopInScroll + clamp01(params.normCenterY) * params.pageHeight;
  return Math.max(0, targetY - params.viewportHeight * 0.42);
}

function normalizeRotationDeg(rot: number): number {
  const m = ((Math.round(rot) % 360) + 360) % 360;
  if (m === 90 || m === 180 || m === 270) return m;
  return 0;
}

async function ensurePdfJsLoaded(): Promise<PdfJsModule> {
  const pdfjs = await import("pdfjs-dist");
  const g = globalThis as Record<string, unknown>;

  if (!g.pdfjsWorker) {
    const isRestrictedEnv =
      typeof window === "undefined" ||
      typeof Worker === "undefined" ||
      window.location.protocol === "file:" ||
      window.location.protocol === "vscode-webview:" ||
      "acquireVsCodeApi" in g ||
      typeof import.meta.url !== "string" ||
      !import.meta.url.endsWith(".js");

    if (isRestrictedEnv) {
      const workerMod = await import("pdfjs-dist/build/pdf.worker.mjs");
      g.pdfjsWorker = workerMod;
    } else {
      const workerUrl = new URL("./pdf.worker.mjs", import.meta.url).href;
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    }
  }
  return pdfjs;
}

function mergeLineNormRects(rects: readonly NormRect[]): NormRect[] {
  if (rects.length <= 1) return [...rects];
  const sorted = [...rects].sort((a, b) =>
    Math.abs(a.y - b.y) < 0.005 ? a.x - b.x : a.y - b.y
  );
  const merged: NormRect[] = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.y - r.y) < 0.006 &&
      Math.abs(prev.h - r.h) < 0.01 &&
      r.x <= prev.x + prev.w + 0.025
    ) {
      const minX = Math.min(prev.x, r.x);
      const minY = Math.min(prev.y, r.y);
      const maxX = Math.max(prev.x + prev.w, r.x + r.w);
      const maxY = Math.max(prev.y + prev.h, r.y + r.h);
      merged[merged.length - 1] = clampNormRect({
        x: minX,
        y: minY,
        w: maxX - minX,
        h: maxY - minY,
      });
    } else {
      merged.push(r);
    }
  }
  return merged;
}

function extractNearbyTextFromPage(
  page: RenderedPdfPage,
  geometry: Geometry2D
): string | null {
  const pageBounds = page.wrapper.getBoundingClientRect();
  if (pageBounds.width <= 0 || pageBounds.height <= 0) return null;

  const targetRect =
    geometry.kind === "rect"
      ? {
          x1: geometry.x - 0.03,
          y1: geometry.y - 0.03,
          x2: geometry.x + geometry.w + 0.03,
          y2: geometry.y + geometry.h + 0.03,
        }
      : {
          x1: geometry.x - 0.1,
          y1: geometry.y - 0.06,
          x2: geometry.x + 0.1,
          y2: geometry.y + 0.06,
        };

  const parts: string[] = [];
  const spans = page.textLayerEl.querySelectorAll("span");
  for (const span of spans) {
    const txt = span.textContent?.trim();
    if (!txt) continue;
    const sb = span.getBoundingClientRect();
    if (sb.width <= 0 || sb.height <= 0) continue;
    const nx1 = (sb.left - pageBounds.left) / pageBounds.width;
    const ny1 = (sb.top - pageBounds.top) / pageBounds.height;
    const nx2 = (sb.right - pageBounds.left) / pageBounds.width;
    const ny2 = (sb.bottom - pageBounds.top) / pageBounds.height;
    if (
      nx2 >= targetRect.x1 &&
      nx1 <= targetRect.x2 &&
      ny2 >= targetRect.y1 &&
      ny1 <= targetRect.y2
    ) {
      parts.push(txt);
    }
  }

  const joined = parts.join(" ").replace(/\s+/g, " ").trim();
  if (!joined) return null;
  return joined.length > 240 ? `${joined.slice(0, 237)}...` : joined;
}

async function captureCanvasPngCrop(
  sourceCanvas: HTMLCanvasElement,
  geometry: Geometry2D,
  contextMode = false
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  if (
    typeof document === "undefined" ||
    sourceCanvas.width < 1 ||
    sourceCanvas.height < 1
  ) {
    return null;
  }
  try {
    const region = contextMode
      ? computeContextCropPixelRegion(
          geometry,
          sourceCanvas.width,
          sourceCanvas.height
        )
      : computeCropPixelRegion(
          geometry,
          sourceCanvas.width,
          sourceCanvas.height
        );

    const out = document.createElement("canvas");
    out.width = region.outWidth;
    out.height = region.outHeight;
    const ctx = out.getContext("2d");
    if (!ctx || typeof out.toBlob !== "function") return null;

    ctx.drawImage(
      sourceCanvas,
      region.sx,
      region.sy,
      region.sw,
      region.sh,
      0,
      0,
      region.outWidth,
      region.outHeight
    );

    const blob = await new Promise<Blob | null>((resolve) =>
      out.toBlob((b) => resolve(b), "image/png")
    );
    if (!blob) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { bytes, width: region.outWidth, height: region.outHeight };
  } catch {
    return null;
  }
}

export const pdfViewerFactory: ViewerFactory = {
  mount(container: HTMLElement, initialProps: ViewerProps): ViewerInstance {
    let props = initialProps;
    let loadSeq = 0;
    let renderSeq = 0;
    let loadedSha = "";
    let loadedPath = "";

    let pdfDoc: PdfDocumentProxy | null = null;
    const pages = new Map<number, RenderedPdfPage>();
    const activeRenderTasks = new Set<RenderTask>();

    let scale = 1.0;
    let fitWidthMode = true;
    let basePage1Width = 612;
    let currentPage = 1;

    let oneShotRegionArmed = false;
    let isDrawingBox = false;
    let drawPageNum: number | null = null;
    let drawStartClientX = 0;
    let drawStartClientY = 0;
    let drawStartNorm = { x: 0, y: 0 };
    let drawCurrentNorm = { x: 0, y: 0 };

    let activeDraft: DraftAnchorInput | null = null;
    let activeDraftPageNum = 1;
    let activeDraftGeometry: Geometry2D | null = null;
    let activeDraftClickCoords: PopoverAnchorCoords | null = null;
    let draftBody = "";
    let pendingScrollThreadId: ThreadId | null = initialProps.selectedThreadId;

    const replyDrafts = new Map<ThreadId, string>();
    const dragOffsets = new Map<string, PopoverDragOffset>();
    let currentPlacement: "above" | "below" = "below";
    let detachCardDrag: (() => void) | null = null;
    let hoveredTextThreadId: ThreadId | null = null;

    const extInit = initialProps.callbacks as ExtendedViewerCallbacks;
    const externalHeaderHost = extInit.headerControlsHost ?? null;
    const standaloneTopStrip = externalHeaderHost
      ? null
      : el("div", { className: "af-top-strip af-viewer-top-strip" });
    const headerControlsTarget = externalHeaderHost ?? standaloneTopStrip!;

    const root = el("div", { className: "af-viewer-shell af-pdf-viewer" });
    const scrollHost = el("div", { className: "af-pdf-scroll" });
    const pagesHost = el("div", { className: "af-pdf-pages" });
    const popoverHost = el("div", { className: "af-popover-host" });

    const pageStatusEl = el(
      "span",
      { className: "af-strip-readout af-mono" },
      "PDF"
    );
    const zoomReadout = el(
      "span",
      { className: "af-strip-zoom af-mono" },
      "100%"
    );
    const fitBtn = el(
      "button",
      {
        type: "button",
        className: "af-strip-btn is-active",
        title: "Fit page width",
        onClick: () => fitToWidth(),
      },
      "Fit"
    ) as HTMLButtonElement;

    function renderHeaderControls(): void {
      clearChildren(headerControlsTarget);
      headerControlsTarget.appendChild(
        el(
          "div",
          { className: "af-strip-group" },
          pageStatusEl,
          el(
            "button",
            {
              type: "button",
              className: "af-strip-btn",
              title: "Zoom out",
              "aria-label": "Zoom out",
              onClick: () => {
                fitWidthMode = false;
                setScale(scale - 0.15);
              },
            },
            "-"
          ),
          zoomReadout,
          el(
            "button",
            {
              type: "button",
              className: "af-strip-btn",
              title: "Zoom in",
              "aria-label": "Zoom in",
              onClick: () => {
                fitWidthMode = false;
                setScale(scale + 0.15);
              },
            },
            "+"
          ),
          fitBtn
        )
      );
    }

    scrollHost.appendChild(pagesHost);
    if (standaloneTopStrip) {
      root.appendChild(standaloneTopStrip);
    }
    root.appendChild(scrollHost);
    root.appendChild(popoverHost);

    clearChildren(container);
    container.appendChild(root);

    function syncControls(): void {
      zoomReadout.textContent = `${Math.round(scale * 100)}%`;
      fitBtn.classList.toggle("is-active", fitWidthMode);
      root.classList.toggle("af-pdf-box-mode", oneShotRegionArmed);
      pageStatusEl.textContent = pdfDoc
        ? `${currentPage} / ${pdfDoc.numPages}`
        : "PDF";
    }

    function armOneShotRegion(): void {
      if (props.readonly) return;
      try {
        window.getSelection()?.removeAllRanges?.();
      } catch {
        // Ignore selection clear failures
      }
      oneShotRegionArmed = true;
      syncControls();
    }

    function disarmOneShotRegion(): void {
      if (!oneShotRegionArmed) return;
      oneShotRegionArmed = false;
      syncControls();
    }

    function fitToWidth(): void {
      fitWidthMode = true;
      const paneWidth = scrollHost.clientWidth || container.clientWidth || 600;
      const next = computePdfFitScale(paneWidth, basePage1Width);
      if (next !== scale) {
        setScale(next);
      } else {
        syncControls();
      }
    }

    function cancelActiveRenderTasks(): void {
      for (const task of activeRenderTasks) {
        try {
          task.cancel();
        } catch {
          // Ignore cancellation errors
        }
      }
      activeRenderTasks.clear();
    }

    function setScale(next: number): void {
      const clamped = Math.max(0.4, Math.min(3.0, Number(next.toFixed(2))));
      if (clamped === scale) {
        syncControls();
        return;
      }
      const prevScale = scale;
      scale = clamped;
      syncControls();
      void renderAllPages(prevScale);
    }

    function estimateScrollContentHeight(): number {
      if (scrollHost.scrollHeight > 0) {
        return scrollHost.scrollHeight;
      }
      let h = 40;
      let count = 0;
      for (const p of pages.values()) {
        h += p.heightPx;
        if (count > 0) h += 18;
        count += 1;
      }
      return h;
    }

    function getPageTopInScroll(pageNum: number): {
      top: number;
      height: number;
    } {
      const pageRec = pages.get(pageNum);
      if (!pageRec) return { top: 20, height: 800 };

      const hostRect =
        typeof scrollHost.getBoundingClientRect === "function"
          ? scrollHost.getBoundingClientRect()
          : null;
      const pageRect =
        typeof pageRec.wrapper.getBoundingClientRect === "function"
          ? pageRec.wrapper.getBoundingClientRect()
          : null;

      if (
        hostRect &&
        pageRect &&
        pageRect.height > 0 &&
        (pageRect.top !== 0 || hostRect.top !== 0 || pageNum === 1)
      ) {
        // Check if pageRect is actually distinct from a mock returning {0,0,w,h}
        if (pageNum === 1 || pageRect.top !== hostRect.top) {
          return {
            top: pageRect.top - hostRect.top + scrollHost.scrollTop,
            height: pageRect.height,
          };
        }
      }

      if (pageRec.wrapper.offsetTop > 0 && pageRec.wrapper.offsetHeight > 0) {
        return {
          top: pageRec.wrapper.offsetTop,
          height: pageRec.wrapper.offsetHeight,
        };
      }

      let accTop = 20;
      for (let p = 1; p < pageNum; p++) {
        const prev = pages.get(p);
        if (prev) {
          accTop += prev.heightPx + 18;
        }
      }
      return {
        top: accTop,
        height: pageRec.heightPx || 800,
      };
    }

    function updateCurrentPageIndicator(): void {
      if (!pdfDoc || pages.size === 0) return;
      const vpH = scrollHost.clientHeight || 600;
      const midY = scrollHost.scrollTop + vpH * 0.4;
      let bestPage = 1;
      let bestDist = Infinity;

      for (const [pNum] of pages) {
        const { top, height } = getPageTopInScroll(pNum);
        const bottom = top + height;
        if (midY >= top && midY <= bottom) {
          bestPage = pNum;
          bestDist = 0;
          break;
        }
        const center = top + height / 2;
        const dist = Math.abs(midY - center);
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = pNum;
        }
      }

      if (bestPage !== currentPage) {
        currentPage = bestPage;
        pageStatusEl.textContent = `${currentPage} / ${pdfDoc.numPages}`;
      }
    }

    async function loadPdfDocument(): Promise<void> {
      const seq = ++loadSeq;
      const targetPath =
        props.target.kind === "workspace_file"
          ? props.target.path
          : props.target.kind === "git_diff_entry"
            ? props.target.new_path
            : props.target.display_name;
      const targetSha =
        props.content.kind === "binary" ? props.content.sha256 : "";
      loadedPath = targetPath;
      loadedSha = targetSha;

      try {
        let bytes: Uint8Array | null = null;
        if (props.callbacks.readArtifactBytes) {
          const res = await props.callbacks.readArtifactBytes(props.target);
          bytes = res.bytes;
        } else if (props.content.kind === "binary" && props.content.raw_url) {
          const resp = await fetch(props.content.raw_url);
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status} fetching PDF`);
          }
          bytes = new Uint8Array(await resp.arrayBuffer());
        }
        if (!bytes || seq !== loadSeq) return;

        const pdfjs = await ensurePdfJsLoaded();
        if (seq !== loadSeq) return;

        if (pdfDoc) {
          cancelActiveRenderTasks();
          await pdfDoc.destroy();
          pdfDoc = null;
        }

        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const loadingTask = pdfjs.getDocument({
          data: copy,
          useWorkerFetch: false,
        });
        const loadedDoc = await loadingTask.promise;
        if (seq !== loadSeq) {
          await loadedDoc.destroy();
          return;
        }
        pdfDoc = loadedDoc;
        currentPage = 1;

        const firstPage = await loadedDoc.getPage(1);
        if (seq !== loadSeq) return;
        const baseVp = firstPage.getViewport({ scale: 1 });
        basePage1Width = baseVp.width || 612;
        if (fitWidthMode) {
          const paneWidth =
            scrollHost.clientWidth || container.clientWidth || 600;
          scale = computePdfFitScale(paneWidth, basePage1Width);
        }

        syncControls();
        await renderAllPages(scale);
      } catch (err) {
        if (seq !== loadSeq) return;
        clearChildren(pagesHost);
        pagesHost.appendChild(
          el(
            "div",
            { className: "af-stage-empty" },
            createIcon("alertCircle", 24),
            el("h2", {}, "Failed to load PDF"),
            el(
              "p",
              { className: "af-mono" },
              err instanceof Error ? err.message : String(err)
            )
          )
        );
      }
    }

    async function renderAllPages(prevScale = scale): Promise<void> {
      if (!pdfDoc) return;
      const seq = ++renderSeq;
      const pdfjs = await import("pdfjs-dist");
      if (seq !== renderSeq) return;

      cancelActiveRenderTasks();
      const prevTop = scrollHost.scrollTop;
      const prevScrollH = estimateScrollContentHeight();

      clearChildren(pagesHost);
      pages.clear();

      const dpr = Math.min(
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
        2.5
      );

      const pageObjs: Array<{
        pageNum: number;
        page: Awaited<ReturnType<PdfDocumentProxy["getPage"]>>;
        pageRec: RenderedPdfPage;
        vp: ReturnType<Awaited<ReturnType<PdfDocumentProxy["getPage"]>>["getViewport"]>;
      }> = [];

      for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
        if (seq !== renderSeq) return;
        const page = await pdfDoc.getPage(pageNum);
        if (seq !== renderSeq) return;

        const baseVp = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale });
        const viewportInfo: ViewportInfo = {
          width: baseVp.width,
          height: baseVp.height,
          rotation_deg: normalizeRotationDeg(page.rotate),
          view_box:
            Array.isArray(page.view) && page.view.length === 4
              ? [page.view[0]!, page.view[1]!, page.view[2]!, page.view[3]!]
              : null,
        };

        const wrapper = el("div", {
          className: "af-pdf-page",
          dataset: { page: String(pageNum) },
          style: {
            width: `${vp.width}px`,
            height: `${vp.height}px`,
          },
        });
        wrapper.style.setProperty("--total-scale-factor", String(vp.scale));

        const canvas = el("canvas", {
          className: "af-pdf-canvas",
        }) as HTMLCanvasElement;
        canvas.width = Math.max(1, Math.floor(vp.width * dpr));
        canvas.height = Math.max(1, Math.floor(vp.height * dpr));
        canvas.style.width = `${vp.width}px`;
        canvas.style.height = `${vp.height}px`;

        const textHighlightSvg = svgEl("svg", {
          className: "af-spatial-overlay af-pdf-text-overlay",
          viewBox: "0 0 1 1",
          preserveAspectRatio: "none",
        });

        const textLayerEl = el("div", {
          className: "textLayer af-pdf-text-layer",
        });

        const overlaySvg = svgEl("svg", {
          className: "af-spatial-overlay af-pdf-overlay",
          viewBox: "0 0 1 1",
          preserveAspectRatio: "none",
        });

        const tagsLayer = el("div", { className: "af-spatial-tags-layer" });

        wrapper.appendChild(canvas);
        wrapper.appendChild(textHighlightSvg);
        wrapper.appendChild(textLayerEl);
        wrapper.appendChild(overlaySvg);
        wrapper.appendChild(tagsLayer);
        pagesHost.appendChild(wrapper);

        const pageRecord: RenderedPdfPage = {
          pageNum,
          wrapper,
          canvas,
          textHighlightSvg,
          textLayerEl,
          overlaySvg,
          tagsLayer,
          viewportInfo,
          widthPx: vp.width,
          heightPx: vp.height,
          plainText: "",
        };
        pages.set(pageNum, pageRecord);

        wrapper.addEventListener("mousedown", (e) =>
          onPageMouseDown(pageNum, e)
        );
        wrapper.addEventListener("mousemove", (e) =>
          onPageMouseMove(pageNum, e)
        );
        wrapper.addEventListener("click", (e) => onPageClick(pageNum, e));
        wrapper.addEventListener("contextmenu", (e) =>
          onPageContextMenu(pageNum, e)
        );

        pageObjs.push({ pageNum, page, pageRec: pageRecord, vp });
      }

      // Restore relative scroll immediately once all page containers exist
      const nextScrollH = estimateScrollContentHeight();
      scrollHost.scrollTop = computeZoomPreservedScrollTop({
        prevScrollTop: prevTop,
        prevScrollHeight: prevScrollH,
        nextScrollHeight: nextScrollH,
        prevScale,
        nextScale: scale,
      });
      updateCurrentPageIndicator();
      renderAllOverlays();
      renderPopover();

      if (pendingScrollThreadId) {
        const targetId = pendingScrollThreadId;
        pendingScrollThreadId = null;
        scrollPageToThread(targetId);
      }

      for (const item of pageObjs) {
        if (seq !== renderSeq) return;
        const { page, pageRec, vp } = item;

        if (pageRec.canvas.getContext("2d")) {
          const renderTask = page.render({
            canvas: pageRec.canvas,
            viewport: vp,
            transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
            background: "rgb(255, 255, 255)",
          });
          activeRenderTasks.add(renderTask);
          try {
            await renderTask.promise;
          } catch (err) {
            if (
              err &&
              typeof err === "object" &&
              (err as { name?: string }).name === "RenderingCancelledException"
            ) {
              return;
            }
          } finally {
            activeRenderTasks.delete(renderTask);
          }
        }

        if (seq !== renderSeq) return;

        const textContent = await page.getTextContent();
        if (seq !== renderSeq) return;

        pageRec.plainText = textContent.items
          .map((it) => ("str" in it ? it.str : ""))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();

        try {
          const tl = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: pageRec.textLayerEl,
            viewport: vp,
          });
          await tl.render();
        } catch {
          // Graceful fallback if TextLayer DOM measurement APIs are unavailable.
        }
      }
    }

    function hitTestPdfTextThread(
      pageNum: number,
      clientX: number,
      clientY: number
    ): ThreadId | null {
      const pageRec = pages.get(pageNum);
      if (!pageRec) return null;
      const bounds = pageRec.wrapper.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return null;
      const nx = (clientX - bounds.left) / bounds.width;
      const ny = (clientY - bounds.top) / bounds.height;
      if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return null;

      for (const detail of props.threads) {
        const sel = getEffectiveSelector(detail);
        if (sel.kind !== "pdf_text") continue;
        for (const seg of sel.segments) {
          if (seg.page !== pageNum) continue;
          for (const r of seg.rects) {
            const nr = clampNormRect(r);
            if (
              nx >= nr.x &&
              nx <= nr.x + nr.w &&
              ny >= nr.y &&
              ny <= nr.y + nr.h
            ) {
              return detail.item.id;
            }
          }
        }
      }
      return null;
    }

    function renderAllOverlays(): void {
      let regionTagNum = 0;

      for (const pageRec of pages.values()) {
        clearChildren(pageRec.textHighlightSvg);
        clearChildren(pageRec.overlaySvg);
        clearChildren(pageRec.tagsLayer);

        for (const detail of props.threads) {
          const sel = getEffectiveSelector(detail);
          const isSelected = props.selectedThreadId === detail.item.id;
          const isHovered = hoveredTextThreadId === detail.item.id;
          const statusClass = markerSlug(detail);

          if (sel.kind === "pdf_text") {
            for (const seg of sel.segments) {
              if (seg.page !== pageRec.pageNum) continue;
              for (const r of seg.rects) {
                const nr = clampNormRect(r);
                pageRec.textHighlightSvg.appendChild(
                  svgEl("rect", {
                    x: nr.x,
                    y: nr.y,
                    width: nr.w,
                    height: nr.h,
                    className: `af-pdf-text-highlight af-spatial-${statusClass} ${isSelected ? "is-selected" : ""} ${isHovered ? "is-hovered" : ""}`,
                    onClick: (e: Event) => {
                      const selection =
                        typeof window !== "undefined"
                          ? window.getSelection()
                          : null;
                      if (selection && selection.isCollapsed === false) {
                        return;
                      }
                      e.stopPropagation();
                      activeDraft = null;
                      props.callbacks.onSelectThread(detail.item.id);
                    },
                  })
                );
              }
            }
          } else if (
            sel.kind === "spatial_region" &&
            sel.page === pageRec.pageNum
          ) {
            const geom = clampGeometry2D(sel.geometry);
            const selectThread = (e: Event) => {
              e.stopPropagation();
              activeDraft = null;
              props.callbacks.onSelectThread(detail.item.id);
            };

            if (geom.kind === "rect") {
              regionTagNum += 1;
              pageRec.overlaySvg.appendChild(
                svgEl("rect", {
                  x: geom.x,
                  y: geom.y,
                  width: geom.w,
                  height: geom.h,
                  className: "af-spatial-box-hit",
                  onClick: selectThread,
                })
              );
              pageRec.overlaySvg.appendChild(
                svgEl("rect", {
                  x: geom.x,
                  y: geom.y,
                  width: geom.w,
                  height: geom.h,
                  className: `af-spatial-box af-spatial-${statusClass} ${isSelected ? "is-selected" : ""}`,
                  onClick: selectThread,
                })
              );
              const tagEl = el(
                "button",
                {
                  type: "button",
                  className: `af-spatial-tag af-spatial-${statusClass} ${isSelected ? "is-selected" : ""}`,
                  title: `Open comment #${regionTagNum}`,
                  style: {
                    left: `${(geom.x * 100).toFixed(4)}%`,
                    top: `${(geom.y * 100).toFixed(4)}%`,
                  },
                  onMouseDown: (e: Event) => e.stopPropagation(),
                  onClick: selectThread,
                },
                `#${regionTagNum}`
              );
              if (geom.y < 0.04) {
                tagEl.classList.add("is-inside-top");
              }
              pageRec.tagsLayer.appendChild(tagEl);
            } else {
              pageRec.overlaySvg.appendChild(
                svgEl(
                  "g",
                  {
                    className: `af-spatial-pin-group af-spatial-${statusClass} ${isSelected ? "is-selected" : ""}`,
                    onClick: selectThread,
                  },
                  svgEl("circle", {
                    cx: geom.x,
                    cy: geom.y,
                    r: "0.015",
                    className: "af-spatial-pin-halo",
                  }),
                  svgEl("circle", {
                    cx: geom.x,
                    cy: geom.y,
                    r: "0.008",
                    className: "af-spatial-pin-dot",
                  })
                )
              );
            }
          }
        }

        if (activeDraft) {
          if (activeDraft.selector.kind === "pdf_text") {
            for (const seg of activeDraft.selector.segments) {
              if (seg.page !== pageRec.pageNum) continue;
              for (const r of seg.rects) {
                pageRec.textHighlightSvg.appendChild(
                  svgEl("rect", {
                    x: r.x,
                    y: r.y,
                    width: r.w,
                    height: r.h,
                    className: "af-pdf-text-highlight af-spatial-draft",
                  })
                );
              }
            }
          } else if (
            activeDraft.selector.kind === "spatial_region" &&
            activeDraft.selector.page === pageRec.pageNum
          ) {
            const geom = clampGeometry2D(activeDraft.selector.geometry);
            if (geom.kind === "rect") {
              pageRec.overlaySvg.appendChild(
                svgEl("rect", {
                  x: geom.x,
                  y: geom.y,
                  width: geom.w,
                  height: geom.h,
                  className: "af-spatial-box af-spatial-draft",
                })
              );
            } else {
              pageRec.overlaySvg.appendChild(
                svgEl("circle", {
                  cx: geom.x,
                  cy: geom.y,
                  r: "0.012",
                  className: "af-spatial-pin-dot af-spatial-draft",
                })
              );
            }
          }
        }

        if (isDrawingBox && drawPageNum === pageRec.pageNum) {
          const r = rectFromDragPoints(
            drawStartNorm.x,
            drawStartNorm.y,
            drawCurrentNorm.x,
            drawCurrentNorm.y
          );
          pageRec.overlaySvg.appendChild(
            svgEl("rect", {
              x: r.x,
              y: r.y,
              width: r.w,
              height: r.h,
              className: "af-spatial-marquee",
            })
          );
        }
      }
    }

    function pageAnchorToViewportCoords(
      pageNum: number,
      geom: Geometry2D
    ): PopoverAnchorCoords {
      const pageRec = pages.get(pageNum);
      if (!pageRec) return { left: 24, top: 44, width: 0, height: 0 };
      const rect = pageRec.wrapper.getBoundingClientRect();
      const pw = rect.width || pageRec.wrapper.offsetWidth || pageRec.widthPx || 600;
      const ph = rect.height || pageRec.wrapper.offsetHeight || pageRec.heightPx || 800;

      if (geom.kind === "rect") {
        return {
          left: rect.left + geom.x * pw,
          top: rect.top + geom.y * ph,
          width: geom.w * pw,
          height: geom.h * ph,
        };
      }
      const pt = geometryAnchorPoint(geom);
      return {
        left: rect.left + pt.x * pw,
        top: rect.top + pt.y * ph,
        width: 14,
        height: 14,
      };
    }

    function activeDragKey(): string | null {
      if (activeDraft) return "draft";
      if (props.selectedThreadId) return props.selectedThreadId;
      return null;
    }

    function currentPopoverAnchor(): PopoverAnchorCoords {
      if (activeDraft) {
        if (activeDraft.selector.kind === "whole_artifact") {
          return { left: 24, top: 44, width: 0, height: 0 };
        }
        if (activeDraftGeometry) {
          return (
            activeDraftClickCoords ??
            pageAnchorToViewportCoords(activeDraftPageNum, activeDraftGeometry)
          );
        }
      }
      if (props.selectedThreadId) {
        const detail = props.threads.find(
          (t) => t.item.id === props.selectedThreadId
        );
        if (detail) {
          const sel = getEffectiveSelector(detail);
          if (sel.kind === "spatial_region" && sel.page) {
            return pageAnchorToViewportCoords(sel.page, sel.geometry);
          }
          if (sel.kind === "pdf_text" && sel.segments[0]) {
            const firstSeg = sel.segments[0];
            const firstRect = firstSeg.rects[0];
            if (firstRect) {
              return pageAnchorToViewportCoords(firstSeg.page, {
                kind: "rect",
                ...firstRect,
              });
            }
          }
          if (sel.kind === "whole_artifact") {
            return { left: 24, top: 44, width: 0, height: 0 };
          }
        }
      }
      return { left: 24, top: 44, width: 0, height: 0 };
    }

    function repositionPopover(): void {
      const card = popoverHost.querySelector(
        ".af-popover-card"
      ) as HTMLElement | null;
      if (!card) return;
      const key = activeDragKey();
      const pos = positionFloatingPopover(card, currentPopoverAnchor(), {
        dragOffset: key ? dragOffsets.get(key) ?? null : null,
      });
      currentPlacement = pos.placement;
    }

    function scrollPageToThread(id: ThreadId): void {
      const detail = props.threads.find((t) => t.item.id === id);
      if (!detail) return;
      const sel = getEffectiveSelector(detail);

      let pageNum: number | null = null;
      let normCenterY = 0.5;

      if (sel.kind === "spatial_region" && sel.page) {
        pageNum = sel.page;
        normCenterY =
          sel.geometry.kind === "rect"
            ? sel.geometry.y + sel.geometry.h / 2
            : sel.geometry.y;
      } else if (sel.kind === "pdf_text" && sel.segments[0]) {
        const seg = sel.segments[0];
        pageNum = seg.page;
        const firstRect = seg.rects[0];
        if (firstRect) {
          normCenterY = firstRect.y + firstRect.h / 2;
        }
      }

      if (!pageNum) return;
      const pageRec = pages.get(pageNum);
      if (!pageRec) return;

      const { top, height } = getPageTopInScroll(pageNum);
      const vpH = scrollHost.clientHeight || 600;
      scrollHost.scrollTop = computePdfHighlightScrollTop({
        pageTopInScroll: top,
        pageHeight: height,
        normCenterY,
        viewportHeight: vpH,
      });
      updateCurrentPageIndicator();
      repositionPopover();
    }

    function bindCardDrag(card: HTMLElement, dragKey: string): void {
      detachCardDrag?.();
      detachCardDrag = attachCardDragBehavior(card, {
        getDragOffset: () => dragOffsets.get(dragKey) ?? null,
        getCurrentPlacement: () => currentPlacement,
        onDragOffsetChange: (offset) => {
          dragOffsets.set(dragKey, offset);
          repositionPopover();
        },
      });
    }

    function resolveReviewPos(threadId: ThreadId) {
      const ext = props.callbacks as ExtendedViewerCallbacks;
      return (
        ext.getThreadReviewPosition?.(threadId) ??
        computeLocalReviewPosition(props.threads, threadId)
      );
    }

    function stepThread(direction: "prev" | "next", threadId: ThreadId): void {
      const ext = props.callbacks as ExtendedViewerCallbacks;
      if (ext.onStepThread) {
        void ext.onStepThread(direction, threadId);
        return;
      }
      if (props.threads.length === 0) return;
      const idx = props.threads.findIndex((t) => t.item.id === threadId);
      const nextIdx =
        idx >= 0
          ? direction === "next"
            ? (idx + 1) % props.threads.length
            : (idx - 1 + props.threads.length) % props.threads.length
          : 0;
      props.callbacks.onSelectThread(props.threads[nextIdx]!.item.id);
    }

    function clearDraftState(): void {
      activeDraft = null;
      activeDraftGeometry = null;
      activeDraftClickCoords = null;
      draftBody = "";
      dragOffsets.delete("draft");
      renderAllOverlays();
      renderPopover();
    }

    function renderPopover(): void {
      const activeEl =
        typeof document !== "undefined" ? document.activeElement : null;
      const hadDraftFocus = Boolean(
        activeEl &&
          activeEl.classList.contains("af-inline-textarea") &&
          popoverHost.contains(activeEl)
      );
      const replyThreadId =
        activeEl &&
        activeEl.classList.contains("af-inline-reply-input") &&
        popoverHost.contains(activeEl)
          ? (activeEl.closest("[data-thread-id]") as HTMLElement | null)?.dataset
              .threadId ?? null
          : null;

      detachCardDrag?.();
      detachCardDrag = null;
      clearChildren(popoverHost);

      if (
        activeDraft &&
        (activeDraftGeometry || activeDraft.selector.kind === "whole_artifact")
      ) {
        const card = renderCommentComposer({
          draft: activeDraft,
          initialBody: draftBody,
          onBodyChange: (b) => {
            draftBody = b;
          },
          onSubmitted: clearDraftState,
          onCancel: clearDraftState,
          callbacks: props.callbacks,
          floating: true,
        });
        popoverHost.appendChild(card);
        repositionPopover();
        bindCardDrag(card, "draft");
        if (hadDraftFocus) {
          focusNoScroll(
            card.querySelector(".af-inline-textarea") as HTMLTextAreaElement | null
          );
        }
        return;
      }

      if (props.selectedThreadId) {
        const detail = props.threads.find(
          (t) => t.item.id === props.selectedThreadId
        );
        if (detail) {
          const anchorSel = getEffectiveSelector(detail);
          const anchorLbl =
            anchorSel.kind === "spatial_region" && anchorSel.page
              ? `p.${anchorSel.page}`
              : anchorSel.kind === "pdf_text" && anchorSel.segments[0]
                ? `p.${anchorSel.segments[0].page}`
                : undefined;

          const card = renderThreadCard({
            detail,
            anchorLabel: anchorLbl,
            expanded: true,
            selected: true,
            readonly: props.readonly,
            floating: true,
            reviewPosition: resolveReviewPos(detail.item.id),
            initialReplyText: replyDrafts.get(detail.item.id) ?? "",
            onReplyTextChange: (t) => replyDrafts.set(detail.item.id, t),
            onClosePopover: () => props.callbacks.onSelectThread(null),
            onStepThread: stepThread,
            callbacks: props.callbacks,
          });
          popoverHost.appendChild(card);
          repositionPopover();
          bindCardDrag(card, detail.item.id);
          if (replyThreadId === detail.item.id) {
            focusNoScroll(
              card.querySelector(
                ".af-inline-reply-input"
              ) as HTMLTextAreaElement | null
            );
          }
        }
      }
    }

    async function createSpatialDraft(
      pageNum: number,
      geometry: Geometry2D,
      clickCoords?: PopoverAnchorCoords
    ): Promise<void> {
      if (props.readonly) return;
      const pageRec = pages.get(pageNum);
      if (!pageRec) return;

      const clamped = clampGeometry2D(geometry);
      const nearby = extractNearbyTextFromPage(pageRec, clamped);
      const tight = await captureCanvasPngCrop(pageRec.canvas, clamped, false);
      const areaRatio = clamped.kind === "rect" ? clamped.w * clamped.h : 0.05;
      const context =
        areaRatio < 0.55
          ? await captureCanvasPngCrop(pageRec.canvas, clamped, true)
          : null;

      const draft: DraftAnchorInput = {
        target: props.target,
        selector: {
          kind: "spatial_region",
          page: pageNum,
          diff_side: null,
          geometry: clamped,
          viewport: pageRec.viewportInfo,
          snapshot: null,
          context_snapshot: null,
          nearby_text: nearby,
          outline_path: [],
        },
        snapshotBytes: tight?.bytes,
        snapshotMeta: tight
          ? { width: tight.width, height: tight.height }
          : undefined,
        contextSnapshotBytes: context?.bytes,
        contextSnapshotMeta: context
          ? { width: context.width, height: context.height }
          : undefined,
      };

      activeDraft = draft;
      activeDraftPageNum = pageNum;
      activeDraftGeometry = clamped;
      activeDraftClickCoords = clickCoords ?? null;
      draftBody = "";
      dragOffsets.delete("draft");
      props.callbacks.onStartDraftAnchor(draft);
      renderAllOverlays();
      renderPopover();
    }

    function startWholeFileDraft(): void {
      if (props.readonly) return;
      const draft: DraftAnchorInput = {
        target: props.target,
        selector: { kind: "whole_artifact" },
      };
      activeDraft = draft;
      activeDraftPageNum = 1;
      activeDraftGeometry = null;
      activeDraftClickCoords = { left: 24, top: 44, width: 0, height: 0 };
      draftBody = "";
      dragOffsets.delete("draft");
      props.callbacks.onStartDraftAnchor(draft);
      renderAllOverlays();
      renderPopover();
    }

    function extractPdfTextSelectionDraft(): {
      draft: DraftAnchorInput;
      pageNum: number;
      anchorGeom: Geometry2D;
    } | null {
      if (typeof window === "undefined") return null;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
      const exact = sel.toString().trim();
      if (!exact) return null;

      const range = sel.getRangeAt(0);
      if (!pagesHost.contains(range.commonAncestorContainer)) return null;

      const rectsByPage = new Map<number, NormRect[]>();
      const clientRects = range.getClientRects();

      for (let i = 0; i < clientRects.length; i++) {
        const cr = clientRects[i]!;
        if (cr.width < 0.5 || cr.height < 0.5) continue;
        const cx = cr.left + cr.width / 2;
        const cy = cr.top + cr.height / 2;

        for (const pageRec of pages.values()) {
          const pb = pageRec.wrapper.getBoundingClientRect();
          if (
            pb.width > 0 &&
            pb.height > 0 &&
            cx >= pb.left &&
            cx <= pb.right &&
            cy >= pb.top &&
            cy <= pb.bottom
          ) {
            const nr = clampNormRect({
              x: (cr.left - pb.left) / pb.width,
              y: (cr.top - pb.top) / pb.height,
              w: cr.width / pb.width,
              h: cr.height / pb.height,
            });
            const list = rectsByPage.get(pageRec.pageNum);
            if (list) list.push(nr);
            else rectsByPage.set(pageRec.pageNum, [nr]);
            break;
          }
        }
      }

      if (
        rectsByPage.size === 0 &&
        typeof range.getBoundingClientRect === "function"
      ) {
        const rb = range.getBoundingClientRect();
        if (rb && rb.width > 0 && rb.height > 0) {
          const cx = rb.left + rb.width / 2;
          const cy = rb.top + rb.height / 2;
          for (const pageRec of pages.values()) {
            const pb = pageRec.wrapper.getBoundingClientRect();
            if (
              pb.width > 0 &&
              pb.height > 0 &&
              cx >= pb.left &&
              cx <= pb.right &&
              cy >= pb.top &&
              cy <= pb.bottom
            ) {
              rectsByPage.set(pageRec.pageNum, [
                clampNormRect({
                  x: (rb.left - pb.left) / pb.width,
                  y: (rb.top - pb.top) / pb.height,
                  w: rb.width / pb.width,
                  h: rb.height / pb.height,
                }),
              ]);
              break;
            }
          }
        }
      }

      if (rectsByPage.size === 0) return null;

      const segments: PdfPageHighlight[] = [];
      for (const [pNum, rawRects] of [...rectsByPage.entries()].sort(
        (a, b) => a[0] - b[0]
      )) {
        const pageRec = pages.get(pNum);
        if (!pageRec) continue;
        const merged = mergeLineNormRects(rawRects);
        if (merged.length > 0) {
          segments.push({
            page: pNum,
            viewport: pageRec.viewportInfo,
            rects: merged,
          });
        }
      }
      if (segments.length === 0) return null;

      const firstPage = pages.get(segments[0]!.page);
      const fullText = firstPage?.plainText ?? "";
      const normExact = exact.replace(/\s+/g, " ").trim();
      const idx = fullText.indexOf(normExact);
      const prefix =
        idx > 0 ? fullText.slice(Math.max(0, idx - 150), idx) : "";
      const suffix =
        idx >= 0
          ? fullText.slice(
              idx + normExact.length,
              idx + normExact.length + 150
            )
          : "";

      const lastSeg = segments[segments.length - 1]!;
      const lastRect = lastSeg.rects[lastSeg.rects.length - 1]!;

      return {
        draft: {
          target: props.target,
          selector: {
            kind: "pdf_text",
            segments,
            quote: { exact, prefix, suffix },
            outline_path: [],
          },
        },
        pageNum: lastSeg.page,
        anchorGeom: { kind: "rect", ...lastRect },
      };
    }

    function openPdfTextDraft(
      extracted: {
        draft: DraftAnchorInput;
        pageNum: number;
        anchorGeom: Geometry2D;
      },
      clickCoords?: PopoverAnchorCoords
    ): void {
      activeDraft = extracted.draft;
      activeDraftPageNum = extracted.pageNum;
      activeDraftGeometry = extracted.anchorGeom;
      activeDraftClickCoords = clickCoords ?? null;
      draftBody = "";
      dragOffsets.delete("draft");
      props.callbacks.onStartDraftAnchor(extracted.draft);
      renderAllOverlays();
      renderPopover();
    }

    function tryClickAwayClose(): void {
      if (activeDraft !== null) {
        const liveTa = popoverHost.querySelector(
          ".af-inline-textarea"
        ) as HTMLTextAreaElement | null;
        const currentText = liveTa ? liveTa.value : draftBody;
        if (currentText.trim().length > 0) {
          return;
        }
        clearDraftState();
        props.callbacks.onSelectThread(null);
        return;
      }
      if (props.selectedThreadId) {
        const liveReply = popoverHost.querySelector(
          ".af-inline-reply-input"
        ) as HTMLTextAreaElement | null;
        const currentReply = liveReply
          ? liveReply.value
          : replyDrafts.get(props.selectedThreadId) ?? "";
        if (currentReply.trim().length > 0) {
          return;
        }
        props.callbacks.onSelectThread(null);
      }
    }

    function onPageMouseDown(pageNum: number, e: MouseEvent): void {
      if (e.button !== 0 || props.readonly) return;
      const targetEl = e.target as HTMLElement | null;
      if (
        !oneShotRegionArmed &&
        !e.shiftKey &&
        targetEl?.closest?.(
          ".af-spatial-box, .af-spatial-box-hit, .af-spatial-tag, .af-spatial-pin-group"
        )
      ) {
        return;
      }
      if (!(oneShotRegionArmed || e.shiftKey)) return;

      e.preventDefault();
      const pageRec = pages.get(pageNum);
      if (!pageRec) return;
      isDrawingBox = true;
      drawPageNum = pageNum;
      drawStartClientX = e.clientX;
      drawStartClientY = e.clientY;
      drawStartNorm = pointFromClientCoords(
        e.clientX,
        e.clientY,
        pageRec.wrapper.getBoundingClientRect()
      );
      drawCurrentNorm = { ...drawStartNorm };
      renderAllOverlays();
    }

    function onPageMouseMove(pageNum: number, e: MouseEvent): void {
      if (oneShotRegionArmed || isDrawingBox) return;
      const hitId = hitTestPdfTextThread(pageNum, e.clientX, e.clientY);
      const pageRec = pages.get(pageNum);
      if (pageRec) {
        pageRec.wrapper.classList.toggle("af-pdf-highlight-hover", hitId !== null);
      }
      if (hitId !== hoveredTextThreadId) {
        hoveredTextThreadId = hitId;
        renderAllOverlays();
      }
    }

    function onPageClick(pageNum: number, e: MouseEvent): void {
      if (isDrawingBox || oneShotRegionArmed) return;
      const targetEl = e.target as HTMLElement | null;
      if (
        targetEl?.closest?.(
          ".af-popover-card, .af-spatial-box, .af-spatial-box-hit, .af-spatial-tag, .af-spatial-pin-group"
        )
      ) {
        return;
      }
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (sel && sel.isCollapsed === false) {
        return;
      }
      const hitId = hitTestPdfTextThread(pageNum, e.clientX, e.clientY);
      if (hitId) {
        e.stopPropagation();
        activeDraft = null;
        props.callbacks.onSelectThread(hitId);
        return;
      }
      tryClickAwayClose();
    }

    function onPageContextMenu(pageNum: number, e: MouseEvent): void {
      if (props.readonly) return;
      if ((e.target as HTMLElement | null)?.closest?.(".af-popover-card")) {
        return;
      }
      e.preventDefault();
      if (oneShotRegionArmed) {
        disarmOneShotRegion();
        return;
      }

      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      const rawSelected = sel && !sel.isCollapsed ? sel.toString() : "";
      const hasSelectedText =
        rawSelected.trim().length > 0 &&
        sel !== null &&
        sel.rangeCount > 0 &&
        pagesHost.contains(sel.getRangeAt(0).commonAncestorContainer);

      const textSel = hasSelectedText ? extractPdfTextSelectionDraft() : null;
      const clickCoords: PopoverAnchorCoords = {
        left: e.clientX,
        top: e.clientY,
        width: 0,
        height: 0,
      };

      const pageRec = pages.get(pageNum);
      if (!pageRec) return;
      const pt = pointFromClientCoords(
        e.clientX,
        e.clientY,
        pageRec.wrapper.getBoundingClientRect()
      );

      if (hasSelectedText) {
        openContextMenu(e.clientX, e.clientY, [
          {
            label: "Copy",
            onSelect: () => {
              void copyTextToClipboard(rawSelected);
            },
          },
          {
            label: "Add Feedback Comment",
            onSelect: () => {
              if (textSel) {
                openPdfTextDraft(textSel, clickCoords);
              } else {
                void createSpatialDraft(
                  pageNum,
                  { kind: "point", x: pt.x, y: pt.y },
                  clickCoords
                );
              }
            },
          },
          {
            label: "Add Feedback Comment on Region...",
            onSelect: () => {
              armOneShotRegion();
            },
          },
          {
            label: "Add Feedback Comment on Whole File",
            onSelect: () => {
              startWholeFileDraft();
            },
          },
        ]);
        return;
      }

      openContextMenu(e.clientX, e.clientY, [
        {
          label: "Add Feedback Comment on Region...",
          onSelect: () => {
            armOneShotRegion();
          },
        },
        {
          label: "Add Feedback Comment",
          onSelect: () =>
            void createSpatialDraft(
              pageNum,
              { kind: "point", x: pt.x, y: pt.y },
              clickCoords
            ),
        },
        {
          label: "Add Feedback Comment on Whole File",
          onSelect: () => {
            startWholeFileDraft();
          },
        },
      ]);
    }

    const onScrollHostClick = (e: MouseEvent) => {
      if (e.target === scrollHost || e.target === pagesHost) {
        const sel = typeof window !== "undefined" ? window.getSelection() : null;
        if (sel && sel.isCollapsed === false) return;
        tryClickAwayClose();
      }
    };

    const onWindowMouseMove = (e: MouseEvent) => {
      if (!isDrawingBox || drawPageNum === null) return;
      const pageRec = pages.get(drawPageNum);
      if (!pageRec) return;
      drawCurrentNorm = pointFromClientCoords(
        e.clientX,
        e.clientY,
        pageRec.wrapper.getBoundingClientRect()
      );
      renderAllOverlays();
    };

    const onWindowMouseUp = (e: MouseEvent) => {
      if (isDrawingBox && drawPageNum !== null) {
        const pNum = drawPageNum;
        const pageRec = pages.get(pNum);
        isDrawingBox = false;
        drawPageNum = null;
        disarmOneShotRegion();
        if (
          pageRec &&
          isSignificantDrag(
            drawStartClientX,
            drawStartClientY,
            e.clientX,
            e.clientY,
            6
          )
        ) {
          const endNorm = pointFromClientCoords(
            e.clientX,
            e.clientY,
            pageRec.wrapper.getBoundingClientRect()
          );
          const rect = rectFromDragPoints(
            drawStartNorm.x,
            drawStartNorm.y,
            endNorm.x,
            endNorm.y
          );
          void createSpatialDraft(pNum, {
            kind: "rect",
            x: rect.x,
            y: rect.y,
            w: rect.w,
            h: rect.h,
          });
        } else {
          renderAllOverlays();
        }
      }
    };

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && oneShotRegionArmed) {
        e.preventDefault();
        e.stopPropagation();
        disarmOneShotRegion();
      }
    };

    const onScrollReposition = () => {
      activeDraftClickCoords = null;
      updateCurrentPageIndicator();
      repositionPopover();
    };
    const onResizeReposition = () => {
      if (fitWidthMode && pdfDoc) {
        fitToWidth();
      } else {
        repositionPopover();
      }
    };

    scrollHost.addEventListener("scroll", onScrollReposition, { passive: true });
    scrollHost.addEventListener("click", onScrollHostClick);
    if (typeof window !== "undefined") {
      window.addEventListener("mousemove", onWindowMouseMove);
      window.addEventListener("mouseup", onWindowMouseUp);
      window.addEventListener("keydown", onWindowKeyDown);
      window.addEventListener("resize", onResizeReposition);
    }

    const onComposerSubmit = () => {
      clearDraftState();
    };
    const onClearDraft = () => {
      clearDraftState();
    };
    root.addEventListener("af-submit-draft", onComposerSubmit);
    root.addEventListener("af-clear-inline-draft", onClearDraft);

    renderHeaderControls();
    syncControls();
    void loadPdfDocument();

    return {
      update(nextProps: ViewerProps): void {
        props = nextProps;

        const nextPath =
          nextProps.target.kind === "workspace_file"
            ? nextProps.target.path
            : nextProps.target.kind === "git_diff_entry"
              ? nextProps.target.new_path
              : nextProps.target.display_name;
        const nextSha =
          nextProps.content.kind === "binary" ? nextProps.content.sha256 : "";

        if (nextPath !== loadedPath || (nextSha && nextSha !== loadedSha)) {
          activeDraft = null;
          activeDraftGeometry = null;
          activeDraftClickCoords = null;
          draftBody = "";
          dragOffsets.clear();
          disarmOneShotRegion();
          pendingScrollThreadId = nextProps.selectedThreadId;
          void loadPdfDocument();
        } else {
          renderHeaderControls();
          syncControls();
          renderAllOverlays();
          renderPopover();
        }
      },

      scrollToThread(id: ThreadId): void {
        if (pages.size === 0) {
          pendingScrollThreadId = id;
          return;
        }
        pendingScrollThreadId = null;
        scrollPageToThread(id);
        renderAllOverlays();
        renderPopover();
      },

      destroy(): void {
        loadSeq += 1;
        renderSeq += 1;
        detachCardDrag?.();
        cancelActiveRenderTasks();
        if (pdfDoc) {
          void pdfDoc.destroy();
          pdfDoc = null;
        }
        scrollHost.removeEventListener("scroll", onScrollReposition);
        scrollHost.removeEventListener("click", onScrollHostClick);
        if (typeof window !== "undefined") {
          window.removeEventListener("mousemove", onWindowMouseMove);
          window.removeEventListener("mouseup", onWindowMouseUp);
          window.removeEventListener("keydown", onWindowKeyDown);
          window.removeEventListener("resize", onResizeReposition);
        }
        root.removeEventListener("af-submit-draft", onComposerSubmit);
        root.removeEventListener("af-clear-inline-draft", onClearDraft);
        if (externalHeaderHost) {
          clearChildren(externalHeaderHost);
        }
        clearChildren(container);
      },
    };
  },
};

export const pdfViewerDescriptor: ViewerDescriptor = {
  id: "pdf",
  displayName: "PDF Viewer",
  priority: 10,
  supports(target) {
    return target.kind !== "git_diff_entry" && target.media_type === "pdf";
  },
  async load() {
    return pdfViewerFactory;
  },
};
