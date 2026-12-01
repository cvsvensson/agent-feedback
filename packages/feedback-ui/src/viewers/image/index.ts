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
import { clearChildren, el, focusNoScroll, svgEl } from "../../ui/dom.js";
import { markerSlug } from "../../ui/format.js";
import {
  attachCardDragBehavior,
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

export function clampImagePanToViewport(
  panX: number,
  panY: number,
  scaledW: number,
  scaledH: number,
  stageW: number,
  stageH: number
): { panX: number; panY: number; canPan: boolean } {
  const canPanX = scaledW > stageW + 0.5;
  const canPanY = scaledH > stageH + 0.5;

  const clampedX = canPanX
    ? Math.max(stageW - scaledW, Math.min(0, panX))
    : (stageW - scaledW) / 2;
  const clampedY = canPanY
    ? Math.max(stageH - scaledH, Math.min(0, panY))
    : (stageH - scaledH) / 2;

  return {
    panX: clampedX,
    panY: clampedY,
    canPan: canPanX || canPanY,
  };
}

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
    let isFitMode = true;
    let panX = 0;
    let panY = 0;
    let spacePressed = false;

    let isPanning = false;
    let panMoved = false;
    let panStartClientX = 0;
    let panStartClientY = 0;
    let panOriginX = 0;
    let panOriginY = 0;

    let oneShotRegionArmed = false;
    let isDrawingBox = false;
    let drawStartClientX = 0;
    let drawStartClientY = 0;
    let drawStartNorm = { x: 0, y: 0 };
    let drawCurrentNorm = { x: 0, y: 0 };

    let activeDraft: DraftAnchorInput | null = null;
    let activeDraftClickCoords: PopoverAnchorCoords | null = null;
    let draftBody = "";
    let pendingScrollThreadId: ThreadId | null = initialProps.selectedThreadId;
    const replyDrafts = new Map<ThreadId, string>();

    const dragOffsets = new Map<string, PopoverDragOffset>();
    let currentPlacement: "above" | "below" = "below";
    let detachCardDrag: (() => void) | null = null;

    const extInit = initialProps.callbacks as ExtendedViewerCallbacks;
    const externalHeaderHost = extInit.headerControlsHost ?? null;
    const standaloneTopStrip = externalHeaderHost
      ? null
      : el("div", { className: "af-top-strip af-viewer-top-strip" });
    const headerControlsTarget = externalHeaderHost ?? standaloneTopStrip!;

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
    const tagsLayer = el("div", { className: "af-spatial-tags-layer" });

    const popoverHost = el("div", { className: "af-popover-host" });

    const zoomToggleBtn = el(
      "button",
      {
        type: "button",
        className: "af-strip-btn af-strip-zoom af-mono",
        title: "Toggle Fit / 100%",
        onClick: () => {
          if (isFitMode) {
            isFitMode = false;
            setZoomAndCenter(1);
          } else {
            fitToStage();
          }
        },
      },
      "100%"
    ) as HTMLButtonElement;

    const fitBtn = el(
      "button",
      {
        type: "button",
        className: "af-strip-btn is-active",
        title: "Fit image to viewport",
        onClick: () => fitToStage(),
      },
      "Fit"
    ) as HTMLButtonElement;

    function renderHeaderControls(): void {
      clearChildren(headerControlsTarget);
      headerControlsTarget.appendChild(
        el(
          "div",
          { className: "af-strip-group" },
          el(
            "button",
            {
              type: "button",
              className: "af-strip-btn",
              title: "Zoom out",
              "aria-label": "Zoom out",
              onClick: () => {
                isFitMode = false;
                zoomAroundCenter(zoom * 0.8);
              },
            },
            "-"
          ),
          zoomToggleBtn,
          el(
            "button",
            {
              type: "button",
              className: "af-strip-btn",
              title: "Zoom in",
              "aria-label": "Zoom in",
              onClick: () => {
                isFitMode = false;
                zoomAroundCenter(zoom * 1.25);
              },
            },
            "+"
          ),
          fitBtn
        )
      );
    }

    frame.appendChild(imgEl);
    frame.appendChild(overlaySvg);
    frame.appendChild(tagsLayer);
    transformLayer.appendChild(frame);
    stage.appendChild(transformLayer);
    if (standaloneTopStrip) {
      root.appendChild(standaloneTopStrip);
    }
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

    function computeFitZoom(): number {
      const sw = stage.clientWidth || 900;
      const sh = stage.clientHeight || 650;
      const pad = 32;
      return Math.min(
        2,
        Math.max(0.1, Math.min((sw - pad) / natW, (sh - pad) / natH))
      );
    }

    function syncZoomReadout(): void {
      zoomToggleBtn.textContent = `${Math.round(zoom * 100)}%`;
      fitBtn.classList.toggle("is-active", isFitMode);
    }

    function applyTransform(): void {
      const sw = stage.clientWidth || 900;
      const sh = stage.clientHeight || 650;
      const clamped = clampImagePanToViewport(
        panX,
        panY,
        natW * zoom,
        natH * zoom,
        sw,
        sh
      );
      panX = clamped.panX;
      panY = clamped.panY;

      frame.style.width = `${natW}px`;
      frame.style.height = `${natH}px`;
      frame.style.setProperty("--af-tag-inv-scale", String(1 / zoom));
      transformLayer.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
      stage.classList.toggle("af-image-can-pan", clamped.canPan);
      syncZoomReadout();
      activeDraftClickCoords = null;
      repositionPopover();
    }

    function fitToStage(): void {
      isFitMode = true;
      setZoomAndCenter(computeFitZoom());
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

    function disarmOneShotRegion(): void {
      if (!oneShotRegionArmed) return;
      oneShotRegionArmed = false;
      root.classList.remove("af-image-box-mode");
    }

    function armOneShotRegion(): void {
      if (props.readonly) return;
      oneShotRegionArmed = true;
      root.classList.add("af-image-box-mode");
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
      clearChildren(tagsLayer);

      let regionTagNum = 0;

      for (const detail of props.threads) {
        const sel = getEffectiveSelector(detail);
        if (sel.kind !== "spatial_region") continue;
        const geom = clampGeometry2D(sel.geometry);
        const isSelected = props.selectedThreadId === detail.item.id;
        const statusClass = markerSlug(detail);

        const selectThread = (e: Event) => {
          e.stopPropagation();
          activeDraft = null;
          props.callbacks.onSelectThread(detail.item.id);
        };

        if (geom.kind === "rect") {
          regionTagNum += 1;
          const visibleRect = svgEl("rect", {
            x: geom.x,
            y: geom.y,
            width: geom.w,
            height: geom.h,
            className: `af-spatial-box af-spatial-${statusClass} ${isSelected ? "is-selected" : ""}`,
            onClick: selectThread,
          });
          const hitRing = svgEl("rect", {
            x: geom.x,
            y: geom.y,
            width: geom.w,
            height: geom.h,
            className: "af-spatial-box-hit",
            onClick: selectThread,
          });
          overlaySvg.appendChild(hitRing);
          overlaySvg.appendChild(visibleRect);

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
          if (geom.y < 0.05) {
            tagEl.classList.add("is-inside-top");
          }
          tagsLayer.appendChild(tagEl);
        } else {
          const g = svgEl(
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

    function activeDragKey(): string | null {
      if (activeDraft) return "draft";
      if (props.selectedThreadId) return props.selectedThreadId;
      return null;
    }

    function currentPopoverAnchor(): PopoverAnchorCoords {
      if (activeDraft) {
        if (activeDraft.selector.kind === "spatial_region") {
          return (
            activeDraftClickCoords ??
            geometryToViewportBox(activeDraft.selector.geometry)
          );
        }
        return { left: 24, top: 44, width: 0, height: 0 };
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
      activeDraftClickCoords = null;
      draftBody = "";
      dragOffsets.delete("draft");
      renderOverlay();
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

      if (activeDraft) {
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
          const card = renderThreadCard({
            detail,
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
      dragOffsets.delete("draft");
      props.callbacks.onStartDraftAnchor(draft);
      renderOverlay();
      renderPopover();
    }

    function startWholeFileDraft(): void {
      if (props.readonly) return;
      const draft: DraftAnchorInput = {
        target: props.target,
        selector: { kind: "whole_artifact" },
      };
      activeDraft = draft;
      activeDraftClickCoords = { left: 24, top: 44, width: 0, height: 0 };
      draftBody = "";
      dragOffsets.delete("draft");
      props.callbacks.onStartDraftAnchor(draft);
      renderOverlay();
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

    const onFrameMouseDown = (e: MouseEvent) => {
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

      if (
        !props.readonly &&
        e.button === 0 &&
        (oneShotRegionArmed || e.shiftKey) &&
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
        panMoved = false;
        panStartClientX = e.clientX;
        panStartClientY = e.clientY;
        panOriginX = panX;
        panOriginY = panY;
      }
    };

    const onStageMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const targetEl = e.target as HTMLElement | null;
      if (
        targetEl?.closest?.(
          ".af-popover-card, .af-spatial-box, .af-spatial-box-hit, .af-spatial-tag, .af-spatial-pin-group"
        )
      ) {
        return;
      }
      if (targetEl === stage || !frame.contains(targetEl)) {
        isPanning = true;
        panMoved = false;
        panStartClientX = e.clientX;
        panStartClientY = e.clientY;
        panOriginX = panX;
        panOriginY = panY;
      }
    };

    const onStageContextMenu = (e: MouseEvent) => {
      if (props.readonly) return;
      if ((e.target as HTMLElement | null)?.closest?.(".af-popover-card")) {
        return;
      }
      e.preventDefault();
      if (oneShotRegionArmed) {
        disarmOneShotRegion();
        return;
      }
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
          label: "Add Feedback Comment on Region...",
          onSelect: () => {
            armOneShotRegion();
          },
        },
        {
          label: "Add Feedback Comment",
          onSelect: () => {
            void createSpatialDraft(
              { kind: "point", x: pt.x, y: pt.y },
              clickCoords
            );
          },
        },
        {
          label: "Add Feedback Comment on Whole File",
          onSelect: () => {
            startWholeFileDraft();
          },
        },
      ]);
    };

    const onStageWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        isFitMode = false;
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
        const dx = e.clientX - panStartClientX;
        const dy = e.clientY - panStartClientY;
        if (Math.hypot(dx, dy) >= 4) {
          panMoved = true;
        }
        panX = panOriginX + dx;
        panY = panOriginY + dy;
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
        if (!panMoved) {
          tryClickAwayClose();
        }
        return;
      }
      if (!isDrawingBox) return;
      isDrawingBox = false;
      disarmOneShotRegion();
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
      if (e.key === "Escape" && oneShotRegionArmed) {
        e.preventDefault();
        e.stopPropagation();
        disarmOneShotRegion();
      }
    };
    const onWindowKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") spacePressed = false;
    };
    const onWindowResize = () => {
      if (isFitMode) {
        fitToStage();
      } else {
        applyTransform();
      }
    };

    frame.addEventListener("mousedown", onFrameMouseDown);
    stage.addEventListener("mousedown", onStageMouseDown);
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
      clearDraftState();
    };
    const onClearDraft = () => {
      clearDraftState();
    };
    root.addEventListener("af-submit-draft", onComposerSubmit);
    root.addEventListener("af-clear-inline-draft", onClearDraft);

    renderHeaderControls();
    void loadImageArtifact();
    renderOverlay();
    renderPopover();

    return {
      update(nextProps: ViewerProps): void {
        props = nextProps;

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
          dragOffsets.clear();
          disarmOneShotRegion();
          pendingScrollThreadId = nextProps.selectedThreadId;
          void loadImageArtifact();
        }
        renderHeaderControls();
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
        detachCardDrag?.();
        revokeObjectUrl();
        frame.removeEventListener("mousedown", onFrameMouseDown);
        stage.removeEventListener("mousedown", onStageMouseDown);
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
        if (externalHeaderHost) {
          clearChildren(externalHeaderHost);
        }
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
