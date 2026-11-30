import type {
  FeedbackDetail,
  Geometry2D,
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
  openContextMenu,
  type PopoverAnchorCoords,
  positionFloatingPopover,
} from "../../ui/popover.js";
import {
  getEffectiveSelector,
  renderCommentComposer,
  renderThreadCard,
} from "../inline-widgets.js";

function parseSvgViewBox(bytes: Uint8Array): [number, number, number, number] | null {
  try {
    const header = new TextDecoder().decode(bytes.subarray(0, 4096));
    const match = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(header);
    if (!match) return null;
    const nums = match[1]!
      .trim()
      .split(/[\s,]+/)
      .map((s) => Number.parseFloat(s));
    if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
      return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
    }
  } catch {
    // Ignore decode failures
  }
  return null;
}

async function captureImagePngCrop(
  img: HTMLImageElement,
  surfaceW: number,
  surfaceH: number,
  geometry: Geometry2D,
  contextMode = false
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  if (typeof document === "undefined" || !img.complete) return null;
  try {
    const region = contextMode
      ? computeContextCropPixelRegion(geometry, surfaceW, surfaceH)
      : computeCropPixelRegion(geometry, surfaceW, surfaceH);
    const canvas = document.createElement("canvas");
    canvas.width = region.outWidth;
    canvas.height = region.outHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx || typeof canvas.toBlob !== "function") return null;

    ctx.drawImage(
      img,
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
      canvas.toBlob((b) => resolve(b), "image/png")
    );
    if (!blob) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { bytes, width: region.outWidth, height: region.outHeight };
  } catch {
    return null;
  }
}

export const imageViewerFactory: ViewerFactory = {
  mount(container: HTMLElement, initialProps: ViewerProps): ViewerInstance {
    let props = initialProps;
    let loadSeq = 0;
    let currentObjectUrl: string | null = null;
    let loadedTargetPath = "";

    let natW = 800;
    let natH = 600;
    let svgViewBox: [number, number, number, number] | null = null;

    let zoom = 1;
    let panX = 0;
    let panY = 0;
    let spacePressed = false;

    let isPanning = false;
    let panStartClientX = 0;
    let panStartClientY = 0;
    let panOriginX = 0;
    let panOriginY = 0;

    let isDrawingBox = false;
    let boxSelectMode = false;
    let drawStartClientX = 0;
    let drawStartClientY = 0;
    let drawStartNorm = { x: 0, y: 0 };
    let drawCurrentNorm = { x: 0, y: 0 };

    let activeDraft: DraftAnchorInput | null = null;
    let activeDraftClickCoords: PopoverAnchorCoords | null = null;
    let draftBody = "";
    let pendingScrollThreadId: ThreadId | null = initialProps.selectedThreadId;
    const replyDrafts = new Map<ThreadId, string>();
    let lastSelectedThreadId: ThreadId | null = initialProps.selectedThreadId;

    const root = el("div", { className: "af-viewer-shell af-image-viewer" });
    const stage = el("div", { className: "af-image-stage" });
    const transformLayer = el("div", { className: "af-image-transform" });
    const frame = el("div", { className: "af-image-frame" });
    const imgEl = el("img", {
      className: "af-image-el",
      alt: "Reviewed artifact",
      draggable: false,
    }) as HTMLImageElement;

    const overlaySvg = svgEl("svg", {
      className: "af-spatial-overlay",
      viewBox: "0 0 1 1",
      preserveAspectRatio: "none",
    });

    const popoverHost = el("div", { className: "af-popover-host" });

    const zoomReadout = el("span", { className: "af-zoom-readout af-mono" }, "100%");
    const boxBtn = el(
      "button",
      {
        type: "button",
        className: "af-btn af-btn-ghost af-btn-xs",
        title: "Toggle box-select mode (or hold Shift + drag anytime)",
        onClick: () => {
          boxSelectMode = !boxSelectMode;
          boxBtn.classList.toggle("is-active", boxSelectMode);
          root.classList.toggle("af-image-box-mode", boxSelectMode);
        },
      },
      createIcon("boxSelect", 13),
      "Draw Box"
    ) as HTMLButtonElement;

    const miniControls = el(
      "div",
      {
        className: "af-canvas-controls",
        onMouseDown: (e: Event) => e.stopPropagation(),
      },
      el(
        "button",
        {
          type: "button",
          className: "af-btn af-btn-ghost af-btn-xs",
          title: "Zoom out",
          onClick: () => zoomAroundCenter(zoom * 0.8),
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
          onClick: () => zoomAroundCenter(zoom * 1.25),
        },
        createIcon("zoomIn", 13)
      ),
      el(
        "button",
        {
          type: "button",
          className: "af-btn af-btn-ghost af-btn-xs",
          title: "Fit image to viewport",
          onClick: () => fitToStage(),
        },
        "Fit"
      ),
      el(
        "button",
        {
          type: "button",
          className: "af-btn af-btn-ghost af-btn-xs",
          title: "Actual size (100%)",
          onClick: () => setZoomAndCenter(1),
        },
        "100%"
      ),
      !props.readonly ? boxBtn : null
    );

    frame.appendChild(imgEl);
    frame.appendChild(overlaySvg);
    transformLayer.appendChild(frame);
    stage.appendChild(transformLayer);
    stage.appendChild(miniControls);
    root.appendChild(stage);
    root.appendChild(popoverHost);

    clearChildren(container);
    container.appendChild(root);

    function currentViewport(): ViewportInfo {
      return {
        width: natW,
        height: natH,
        rotation_deg: 0,
        view_box: svgViewBox,
      };
    }

    function applyTransform(): void {
      frame.style.width = `${natW}px`;
      frame.style.height = `${natH}px`;
      transformLayer.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
      zoomReadout.textContent = `${Math.round(zoom * 100)}%`;
      activeDraftClickCoords = null;
      repositionPopover();
    }

    function fitToStage(): void {
      const sw = stage.clientWidth || 900;
      const sh = stage.clientHeight || 650;
      const pad = 48;
      const fitZoom = Math.min(
        2,
        Math.max(0.1, Math.min((sw - pad) / natW, (sh - pad) / natH))
      );
      setZoomAndCenter(fitZoom);
    }

    function setZoomAndCenter(nextZoom: number): void {
      zoom = Math.max(0.1, Math.min(12, nextZoom));
      const sw = stage.clientWidth || 900;
      const sh = stage.clientHeight || 650;
      panX = (sw - natW * zoom) / 2;
      panY = (sh - natH * zoom) / 2;
      applyTransform();
    }

    function zoomAroundCenter(nextZoom: number): void {
      const sw = stage.clientWidth || 900;
      const sh = stage.clientHeight || 650;
      zoomAroundStagePoint(nextZoom, sw / 2, sh / 2);
    }

    function zoomAroundStagePoint(
      nextZoom: number,
      stageX: number,
      stageY: number
    ): void {
      const clamped = Math.max(0.1, Math.min(12, nextZoom));
      const imgX = (stageX - panX) / zoom;
      const imgY = (stageY - panY) / zoom;
      zoom = clamped;
      panX = stageX - imgX * zoom;
      panY = stageY - imgY * zoom;
      applyTransform();
    }

    function revokeObjectUrl(): void {
      if (currentObjectUrl && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(currentObjectUrl);
        currentObjectUrl = null;
      }
    }

    async function loadImageArtifact(): Promise<void> {
      const seq = ++loadSeq;
      const path =
        props.target.kind === "workspace_file"
          ? props.target.path
          : props.target.kind === "git_diff_entry"
            ? props.target.new_path
            : props.target.display_name;
      loadedTargetPath = path;
      svgViewBox = null;

      try {
        let srcUrl = "";
        if (props.callbacks.readArtifactBytes) {
          const { bytes, mimeType } = await props.callbacks.readArtifactBytes(
            props.target
          );
          if (seq !== loadSeq) return;
          if (props.target.media_type === "svg") {
            svgViewBox = parseSvgViewBox(bytes);
          }
          if (
            typeof Blob !== "undefined" &&
            typeof URL !== "undefined" &&
            typeof URL.createObjectURL === "function"
          ) {
            revokeObjectUrl();
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            const resolvedMime =
              props.target.media_type === "svg"
                ? "image/svg+xml"
                : mimeType || "image/png";
            currentObjectUrl = URL.createObjectURL(
              new Blob([copy], { type: resolvedMime })
            );
            srcUrl = currentObjectUrl;
          }
        } else if (props.content.kind === "binary" && props.content.raw_url) {
          srcUrl = props.content.raw_url;
        }

        if (srcUrl) {
          imgEl.onload = () => {
            if (seq !== loadSeq) return;
            natW = imgEl.naturalWidth || svgViewBox?.[2] || 800;
            natH = imgEl.naturalHeight || svgViewBox?.[3] || 600;
            fitToStage();
            if (pendingScrollThreadId) {
              const targetId = pendingScrollThreadId;
              pendingScrollThreadId = null;
              centerOnThread(targetId);
            }
            renderOverlay();
            renderPopover();
          };
          imgEl.src = srcUrl;
        }
      } catch {
        // Error banner is handled by store when readArtifact fails
      }
    }

    function renderOverlay(): void {
      clearChildren(overlaySvg);

      for (const detail of props.threads) {
        const sel = getEffectiveSelector(detail);
        if (sel.kind !== "spatial_region") continue;
        const geom = clampGeometry2D(sel.geometry);
        const isSelected = props.selectedThreadId === detail.item.id;
        const statusClass = statusSlug(detail.item.status);

        if (geom.kind === "rect") {
          const rect = svgEl("rect", {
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
          });
          overlaySvg.appendChild(rect);
        } else {
          const g = svgEl(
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
          );
          overlaySvg.appendChild(g);
        }
      }

      if (activeDraft && activeDraft.selector.kind === "spatial_region") {
        const geom = clampGeometry2D(activeDraft.selector.geometry);
        if (geom.kind === "rect") {
          overlaySvg.appendChild(
            svgEl("rect", {
              x: geom.x,
              y: geom.y,
              width: geom.w,
              height: geom.h,
              className: "af-spatial-box af-spatial-draft",
            })
          );
        } else {
          overlaySvg.appendChild(
            svgEl("circle", {
              cx: geom.x,
              cy: geom.y,
              r: "0.012",
              className: "af-spatial-pin-dot af-spatial-draft",
            })
          );
        }
      }

      if (isDrawingBox) {
        const r = rectFromDragPoints(
          drawStartNorm.x,
          drawStartNorm.y,
          drawCurrentNorm.x,
          drawCurrentNorm.y
        );
        overlaySvg.appendChild(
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

    function geometryToViewportBox(geom: Geometry2D): PopoverAnchorCoords {
      const rect = frame.getBoundingClientRect();
      const fw = rect.width || natW * zoom;
      const fh = rect.height || natH * zoom;
      const baseLeft = rect.left || panX;
      const baseTop = rect.top || panY;
      if (geom.kind === "rect") {
        return {
          left: baseLeft + geom.x * fw,
          top: baseTop + geom.y * fh,
          width: geom.w * fw,
          height: geom.h * fh,
        };
      }
      const pt = geometryAnchorPoint(geom);
      return {
        left: baseLeft + pt.x * fw,
        top: baseTop + pt.y * fh,
        width: 14,
        height: 14,
      };
    }

    function currentPopoverAnchor(): PopoverAnchorCoords {
      if (activeDraft && activeDraft.selector.kind === "spatial_region") {
        return (
          activeDraftClickCoords ??
          geometryToViewportBox(activeDraft.selector.geometry)
        );
      }
      if (props.selectedThreadId) {
        const detail = props.threads.find(
          (t) => t.item.id === props.selectedThreadId
        );
        if (detail) {
          const sel = getEffectiveSelector(detail);
          if (sel.kind === "spatial_region") {
            return geometryToViewportBox(sel.geometry);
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

    function centerOnThread(id: ThreadId): void {
      const detail = props.threads.find((t) => t.item.id === id);
      if (!detail) return;
      const sel = getEffectiveSelector(detail);
      if (sel.kind === "spatial_region") {
        const sw = stage.clientWidth || 900;
        const sh = stage.clientHeight || 650;
        const pt = geometryAnchorPoint(sel.geometry);
        panX = sw / 2 - pt.x * natW * zoom;
        panY = sh / 2 - pt.y * natH * zoom;
        applyTransform();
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

      if (activeDraft && activeDraft.selector.kind === "spatial_region") {
        const card = renderCommentComposer({
          draft: activeDraft,
          initialBody: draftBody,
          onBodyChange: (b) => {
            draftBody = b;
          },
          onCancel: () => {
            activeDraft = null;
            activeDraftClickCoords = null;
            draftBody = "";
            renderOverlay();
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
      geometry: Geometry2D,
      clickCoords?: PopoverAnchorCoords
    ): Promise<void> {
      if (props.readonly) return;
      const clamped = clampGeometry2D(geometry);
      const viewport = currentViewport();
      const tight = await captureImagePngCrop(imgEl, natW, natH, clamped, false);
      const areaRatio =
        clamped.kind === "rect" ? clamped.w * clamped.h : 0.05;
      const context =
        areaRatio < 0.55
          ? await captureImagePngCrop(imgEl, natW, natH, clamped, true)
          : null;

      const draft: DraftAnchorInput = {
        target: props.target,
        selector: {
          kind: "spatial_region",
          page: null,
          diff_side: null,
          geometry: clamped,
          viewport,
          snapshot: null,
          context_snapshot: null,
          nearby_text: null,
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
      activeDraftClickCoords = clickCoords ?? null;
      draftBody = "";
      props.callbacks.onStartDraftAnchor(draft);
      renderOverlay();
      renderPopover();
    }

    const onFrameMouseDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest(".af-spatial-box, .af-spatial-pin-group")) {
        return;
      }

      if (
        !props.readonly &&
        e.button === 0 &&
        (boxSelectMode || e.shiftKey) &&
        !(spacePressed || e.altKey)
      ) {
        e.preventDefault();
        const bounds = frame.getBoundingClientRect();
        drawStartClientX = e.clientX;
        drawStartClientY = e.clientY;
        drawStartNorm = pointFromClientCoords(e.clientX, e.clientY, bounds);
        drawCurrentNorm = { ...drawStartNorm };
        isDrawingBox = true;
        renderOverlay();
        return;
      }

      if (e.button === 1 || e.button === 0) {
        e.preventDefault();
        isPanning = true;
        panStartClientX = e.clientX;
        panStartClientY = e.clientY;
        panOriginX = panX;
        panOriginY = panY;
      }
    };

    const onStageContextMenu = (e: MouseEvent) => {
      if (props.readonly) return;
      if ((e.target as HTMLElement).closest(".af-popover-card, .af-canvas-controls")) {
        return;
      }
      e.preventDefault();
      const bounds = frame.getBoundingClientRect();
      const pt = pointFromClientCoords(e.clientX, e.clientY, bounds);
      const clickCoords: PopoverAnchorCoords = {
        left: e.clientX,
        top: e.clientY,
        width: 0,
        height: 0,
      };
      openContextMenu(e.clientX, e.clientY, [
        {
          label: "Add Feedback Comment Here",
          onSelect: () => {
            void createSpatialDraft(
              { kind: "point", x: pt.x, y: pt.y },
              clickCoords
            );
          },
        },
      ]);
    };

    const onStageWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = stage.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        zoomAroundStagePoint(zoom * factor, sx, sy);
      } else {
        panX -= e.deltaX;
        panY -= e.deltaY;
        applyTransform();
      }
    };

    const onWindowMouseMove = (e: MouseEvent) => {
      if (isPanning) {
        panX = panOriginX + (e.clientX - panStartClientX);
        panY = panOriginY + (e.clientY - panStartClientY);
        applyTransform();
        return;
      }
      if (isDrawingBox) {
        drawCurrentNorm = pointFromClientCoords(
          e.clientX,
          e.clientY,
          frame.getBoundingClientRect()
        );
        renderOverlay();
      }
    };

    const onWindowMouseUp = (e: MouseEvent) => {
      if (isPanning) {
        isPanning = false;
        return;
      }
      if (!isDrawingBox) return;
      isDrawingBox = false;
      const endNorm = pointFromClientCoords(
        e.clientX,
        e.clientY,
        frame.getBoundingClientRect()
      );
      if (
        isSignificantDrag(
          drawStartClientX,
          drawStartClientY,
          e.clientX,
          e.clientY,
          6
        )
      ) {
        const rect = rectFromDragPoints(
          drawStartNorm.x,
          drawStartNorm.y,
          endNorm.x,
          endNorm.y
        );
        void createSpatialDraft({
          kind: "rect",
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
        });
      } else {
        renderOverlay();
      }
    };

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space") spacePressed = true;
    };
    const onWindowKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") spacePressed = false;
    };
    const onWindowResize = () => {
      repositionPopover();
    };

    frame.addEventListener("mousedown", onFrameMouseDown);
    stage.addEventListener("contextmenu", onStageContextMenu);
    stage.addEventListener("wheel", onStageWheel, { passive: false });
    if (typeof window !== "undefined") {
      window.addEventListener("mousemove", onWindowMouseMove);
      window.addEventListener("mouseup", onWindowMouseUp);
      window.addEventListener("keydown", onWindowKeyDown);
      window.addEventListener("keyup", onWindowKeyUp);
      window.addEventListener("resize", onWindowResize);
    }

    const onComposerSubmit = () => {
      activeDraft = null;
      activeDraftClickCoords = null;
      draftBody = "";
      renderOverlay();
      renderPopover();
    };
    const onClearDraft = () => {
      activeDraft = null;
      activeDraftClickCoords = null;
      draftBody = "";
      renderOverlay();
      renderPopover();
    };
    root.addEventListener("af-submit-draft", onComposerSubmit);
    root.addEventListener("af-clear-inline-draft", onClearDraft);

    void loadImageArtifact();
    renderOverlay();
    renderPopover();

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

        if (nextPath !== loadedTargetPath) {
          activeDraft = null;
          activeDraftClickCoords = null;
          draftBody = "";
          pendingScrollThreadId = nextProps.selectedThreadId;
          void loadImageArtifact();
        }
        renderOverlay();
        renderPopover();
      },

      scrollToThread(id: ThreadId): void {
        pendingScrollThreadId = id;
        centerOnThread(id);
        renderOverlay();
        renderPopover();
      },

      destroy(): void {
        loadSeq += 1;
        revokeObjectUrl();
        frame.removeEventListener("mousedown", onFrameMouseDown);
        stage.removeEventListener("contextmenu", onStageContextMenu);
        stage.removeEventListener("wheel", onStageWheel);
        if (typeof window !== "undefined") {
          window.removeEventListener("mousemove", onWindowMouseMove);
          window.removeEventListener("mouseup", onWindowMouseUp);
          window.removeEventListener("keydown", onWindowKeyDown);
          window.removeEventListener("keyup", onWindowKeyUp);
          window.removeEventListener("resize", onWindowResize);
        }
        root.removeEventListener("af-submit-draft", onComposerSubmit);
        root.removeEventListener("af-clear-inline-draft", onClearDraft);
        clearChildren(container);
      },
    };
  },
};

export const imageViewerDescriptor: ViewerDescriptor = {
  id: "image",
  displayName: "Image & SVG Viewer",
  priority: 10,
  supports(target) {
    return (
      target.kind !== "git_diff_entry" &&
      (target.media_type === "raster_image" || target.media_type === "svg")
    );
  },
  async load() {
    return imageViewerFactory;
  },
};
