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
import { statusSlug } from "../../ui/format.js";
import {
  copyTextToClipboard,
  openContextMenu,
  type PopoverAnchorCoords,
  positionFloatingPopover,
} from "../../ui/popover.js";
import {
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
  textLayerEl: HTMLElement;
  overlaySvg: SVGSVGElement;
  viewportInfo: ViewportInfo;
  plainText: string;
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

    let scale = 1.25;
    let boxSelectMode = false;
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
    let lastSelectedThreadId: ThreadId | null = initialProps.selectedThreadId;

    const root = el("div", { className: "af-viewer-shell af-pdf-viewer" });
    const scrollHost = el("div", { className: "af-pdf-scroll" });
    const pagesHost = el("div", { className: "af-pdf-pages" });
    const popoverHost = el("div", { className: "af-popover-host" });

    const pageStatusEl = el("span", { className: "af-zoom-readout af-mono" }, "PDF");
    const zoomReadout = el("span", { className: "af-zoom-readout af-mono" }, "125%");
    const boxBtn = el(
      "button",
      {
        type: "button",
        className: "af-btn af-btn-ghost af-btn-xs",
        title: "Toggle box-select mode (or hold Shift + drag anytime)",
        onClick: () => {
          boxSelectMode = !boxSelectMode;
          syncControls();
        },
      },
      createIcon("boxSelect", 13),
      "Draw Box"
    ) as HTMLButtonElement;

    const controls = el(
      "div",
      {
        className: "af-canvas-controls",
        onMouseDown: (e: Event) => e.stopPropagation(),
      },
      pageStatusEl,
      el(
        "button",
        {
          type: "button",
          className: "af-btn af-btn-ghost af-btn-xs",
          title: "Zoom out",
          onClick: () => setScale(scale - 0.2),
        },
        createIcon("zoomOut", 13)
      ),
      zoomReadout,
      el(
        "button",
        {
          type: "button",
          className: "af-btn af-btn-ghost af-btn-xs",
          title: "Zoom in",
          onClick: () => setScale(scale + 0.2),
        },
        createIcon("zoomIn", 13)
      ),
      !props.readonly ? boxBtn : null
    );

    scrollHost.appendChild(pagesHost);
    root.appendChild(scrollHost);
    root.appendChild(popoverHost);
    root.appendChild(controls);

    clearChildren(container);
    container.appendChild(root);

    function syncControls(): void {
      zoomReadout.textContent = `${Math.round(scale * 100)}%`;
      boxBtn.classList.toggle("is-active", boxSelectMode);
      root.classList.toggle("af-pdf-box-mode", boxSelectMode);
      pageStatusEl.textContent = pdfDoc ? `${pdfDoc.numPages}p` : "PDF";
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
      const clamped = Math.max(0.5, Math.min(3.0, Number(next.toFixed(2))));
      if (clamped === scale) return;
      scale = clamped;
      syncControls();
      void renderAllPages();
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
        syncControls();
        await renderAllPages();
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

    async function renderAllPages(): Promise<void> {
      if (!pdfDoc) return;
      const seq = ++renderSeq;
      const pdfjs = await import("pdfjs-dist");
      if (seq !== renderSeq) return;

      cancelActiveRenderTasks();
      const prevTop = scrollHost.scrollTop;
      clearChildren(pagesHost);
      pages.clear();

      const dpr = Math.min(
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
        2.5
      );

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
          view_box: Array.isArray(page.view) && page.view.length === 4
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

        const textLayerEl = el("div", {
          className: "textLayer af-pdf-text-layer",
        });

        const overlaySvg = svgEl("svg", {
          className: "af-spatial-overlay af-pdf-overlay",
          viewBox: "0 0 1 1",
          preserveAspectRatio: "none",
        });

        wrapper.appendChild(canvas);
        wrapper.appendChild(textLayerEl);
        wrapper.appendChild(overlaySvg);
        pagesHost.appendChild(wrapper);

        const pageRecord: RenderedPdfPage = {
          pageNum,
          wrapper,
          canvas,
          textLayerEl,
          overlaySvg,
          viewportInfo,
          plainText: "",
        };
        pages.set(pageNum, pageRecord);

        // Bind page pointer interactions
        wrapper.addEventListener("mousedown", (e) => onPageMouseDown(pageNum, e));
        wrapper.addEventListener("contextmenu", (e) =>
          onPageContextMenu(pageNum, e)
        );

        if (canvas.getContext("2d")) {
          const renderTask = page.render({
            canvas,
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

        pageRecord.plainText = textContent.items
          .map((item) => ("str" in item ? item.str : ""))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();

        try {
          const tl = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: textLayerEl,
            viewport: vp,
          });
          await tl.render();
        } catch {
          // Graceful fallback if TextLayer DOM measurement APIs are unavailable.
        }
      }

      scrollHost.scrollTop = prevTop;
      renderAllOverlays();
      renderPopover();
      if (pendingScrollThreadId) {
        const targetId = pendingScrollThreadId;
        pendingScrollThreadId = null;
        scrollPageToThread(targetId);
      }
    }

    function renderAllOverlays(): void {
      for (const pageRec of pages.values()) {
        clearChildren(pageRec.overlaySvg);

        for (const detail of props.threads) {
          const sel = getEffectiveSelector(detail);
          const isSelected = props.selectedThreadId === detail.item.id;
          const statusClass = statusSlug(detail.item.status);

          if (sel.kind === "pdf_text") {
            for (const seg of sel.segments) {
              if (seg.page !== pageRec.pageNum) continue;
              for (const r of seg.rects) {
                const nr = clampNormRect(r);
                pageRec.overlaySvg.appendChild(
                  svgEl("rect", {
                    x: nr.x,
                    y: nr.y,
                    width: nr.w,
                    height: nr.h,
                    className: `af-pdf-text-highlight af-spatial-${statusClass} ${isSelected ? "is-selected" : ""}`,
                    onClick: (e: Event) => {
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
            if (geom.kind === "rect") {
              pageRec.overlaySvg.appendChild(
                svgEl("rect", {
                  x: geom.x,
                  y: geom.y,
                  width: geom.w,
                  height: geom.h,
                  className: `af-spatial-box af-spatial-${statusClass} ${isSelected ? "is-selected" : ""}`,
                  onClick: (e: Event) => {
                    e.stopPropagation();
                    activeDraft = null;
                    props.callbacks.onSelectThread(detail.item.id);
                  },
                })
              );
            } else {
              pageRec.overlaySvg.appendChild(
                svgEl(
                  "g",
                  {
                    className: `af-spatial-pin-group af-spatial-${statusClass} ${isSelected ? "is-selected" : ""}`,
                    onClick: (e: Event) => {
                      e.stopPropagation();
                      activeDraft = null;
                      props.callbacks.onSelectThread(detail.item.id);
                    },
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
                pageRec.overlaySvg.appendChild(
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
      if (!pageRec) return { left: 24, top: 24, width: 0, height: 0 };
      const rect = pageRec.wrapper.getBoundingClientRect();
      const pw = rect.width || pageRec.wrapper.offsetWidth || 600;
      const ph = rect.height || pageRec.wrapper.offsetHeight || 800;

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

    function currentPopoverAnchor(): PopoverAnchorCoords {
      if (activeDraft && activeDraftGeometry) {
        return (
          activeDraftClickCoords ??
          pageAnchorToViewportCoords(activeDraftPageNum, activeDraftGeometry)
        );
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
        }
      }
      return { left: 24, top: 24, width: 0, height: 0 };
    }

    function repositionPopover(): void {
      const card = popoverHost.querySelector(
        ".af-popover-card"
      ) as HTMLElement | null;
      if (!card) return;
      positionFloatingPopover(card, currentPopoverAnchor());
    }

    function scrollPageToThread(id: ThreadId): void {
      const detail = props.threads.find((t) => t.item.id === id);
      if (!detail) return;
      const sel = getEffectiveSelector(detail);
      let pageNum: number | null = null;
      if (sel.kind === "spatial_region" && sel.page) {
        pageNum = sel.page;
      } else if (sel.kind === "pdf_text" && sel.segments[0]) {
        pageNum = sel.segments[0].page;
      }
      if (pageNum) {
        const pageRec = pages.get(pageNum);
        if (
          pageRec &&
          typeof pageRec.wrapper.scrollIntoView === "function"
        ) {
          pageRec.wrapper.scrollIntoView({
            block: "center",
            behavior: "smooth",
          });
        }
      }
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

      clearChildren(popoverHost);

      if (activeDraft && activeDraftGeometry) {
        const card = renderCommentComposer({
          draft: activeDraft,
          initialBody: draftBody,
          onBodyChange: (b) => {
            draftBody = b;
          },
          onCancel: () => {
            activeDraft = null;
            activeDraftGeometry = null;
            activeDraftClickCoords = null;
            draftBody = "";
            renderAllOverlays();
            renderPopover();
          },
          callbacks: props.callbacks,
          floating: true,
        });
        popoverHost.appendChild(card);
        positionFloatingPopover(card, currentPopoverAnchor());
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
          const card = renderThreadCard({
            detail,
            expanded: true,
            selected: true,
            readonly: props.readonly,
            floating: true,
            initialReplyText: replyDrafts.get(detail.item.id) ?? "",
            onReplyTextChange: (t) => replyDrafts.set(detail.item.id, t),
            onClosePopover: () => props.callbacks.onSelectThread(null),
            callbacks: props.callbacks,
          });
          popoverHost.appendChild(card);
          positionFloatingPopover(card, currentPopoverAnchor());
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
      props.callbacks.onStartDraftAnchor(extracted.draft);
      renderAllOverlays();
      renderPopover();
    }

    function onPageMouseDown(pageNum: number, e: MouseEvent): void {
      if (e.button !== 0 || props.readonly) return;
      if ((e.target as HTMLElement).closest(".af-pdf-text-highlight, .af-spatial-box, .af-spatial-pin-group")) {
        return;
      }
      if (!(boxSelectMode || e.shiftKey)) return;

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

    function onPageContextMenu(pageNum: number, e: MouseEvent): void {
      if (props.readonly) return;
      if ((e.target as HTMLElement | null)?.closest(".af-popover-card")) return;
      e.preventDefault();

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

      if (hasSelectedText && textSel) {
        openContextMenu(e.clientX, e.clientY, [
          {
            label: "Add Feedback Comment",
            onSelect: () => openPdfTextDraft(textSel, clickCoords),
          },
          {
            label: "Copy",
            onSelect: () => {
              void copyTextToClipboard(rawSelected);
            },
          },
        ]);
        return;
      }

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
            label: "Add Feedback Comment",
            onSelect: () =>
              void createSpatialDraft(
                pageNum,
                { kind: "point", x: pt.x, y: pt.y },
                clickCoords
              ),
          },
          {
            label: "Copy",
            onSelect: () => {
              void copyTextToClipboard(rawSelected);
            },
          },
        ]);
        return;
      }

      openContextMenu(e.clientX, e.clientY, [
        {
          label: "Add Feedback Comment Here",
          onSelect: () =>
            void createSpatialDraft(
              pageNum,
              { kind: "point", x: pt.x, y: pt.y },
              clickCoords
            ),
        },
      ]);
    }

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

    const onScrollReposition = () => {
      activeDraftClickCoords = null;
      repositionPopover();
    };
    const onResizeReposition = () => {
      repositionPopover();
    };

    scrollHost.addEventListener("scroll", onScrollReposition, { passive: true });
    if (typeof window !== "undefined") {
      window.addEventListener("mousemove", onWindowMouseMove);
      window.addEventListener("mouseup", onWindowMouseUp);
      window.addEventListener("resize", onResizeReposition);
    }

    const onComposerSubmit = () => {
      activeDraft = null;
      activeDraftGeometry = null;
      activeDraftClickCoords = null;
      draftBody = "";
      renderAllOverlays();
      renderPopover();
    };
    const onClearDraft = () => {
      activeDraft = null;
      activeDraftGeometry = null;
      activeDraftClickCoords = null;
      draftBody = "";
      renderAllOverlays();
      renderPopover();
    };
    root.addEventListener("af-submit-draft", onComposerSubmit);
    root.addEventListener("af-clear-inline-draft", onClearDraft);

    syncControls();
    void loadPdfDocument();

    return {
      update(nextProps: ViewerProps): void {
        const prevThreadCount = props.threads.length;
        props = nextProps;
        if (
          activeDraft &&
          nextProps.selectedThreadId &&
          nextProps.selectedThreadId !== lastSelectedThreadId &&
          nextProps.threads.length > prevThreadCount
        ) {
          activeDraft = null;
          activeDraftGeometry = null;
          activeDraftClickCoords = null;
          draftBody = "";
        }
        lastSelectedThreadId = nextProps.selectedThreadId;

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
          pendingScrollThreadId = nextProps.selectedThreadId;
          void loadPdfDocument();
        } else {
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
        cancelActiveRenderTasks();
        if (pdfDoc) {
          void pdfDoc.destroy();
          pdfDoc = null;
        }
        scrollHost.removeEventListener("scroll", onScrollReposition);
        if (typeof window !== "undefined") {
          window.removeEventListener("mousemove", onWindowMouseMove);
          window.removeEventListener("mouseup", onWindowMouseUp);
          window.removeEventListener("resize", onResizeReposition);
        }
        root.removeEventListener("af-submit-draft", onComposerSubmit);
        root.removeEventListener("af-clear-inline-draft", onClearDraft);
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
