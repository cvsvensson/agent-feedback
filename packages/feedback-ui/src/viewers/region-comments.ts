import type {
  AnchorSelector,
  ArtifactTarget,
  FeedbackDetail,
  Geometry2D,
  NormRect,
  ThreadId,
  ViewportInfo,
} from "@agent-feedback/protocol";
import type { DraftAnchorInput, ViewerProps } from "@agent-feedback/protocol";
import {
  clampGeometry2D,
  computeContextCropPixelRegion,
  computeCropPixelRegion,
  type CropPixelRegion,
  isSignificantDrag,
  pointFromClientCoords,
  rectFromDragPoints,
} from "../core/spatial.js";
import { threadNumber } from "../core/store.js";
import { clearChildren, el, focusNoScroll, svgEl } from "../ui/dom.js";
import { markerSlug } from "../ui/format.js";
import {
  attachCardDragBehavior,
  copyTextToClipboard,
  dragOffsetFrom,
  openContextMenu,
  type PopoverAnchorCoords,
  type PopoverDragOffset,
  positionFloatingPopover,
} from "../ui/popover.js";
import {
  getEffectiveSelector,
  renderCommentComposer,
  renderThreadCard,
} from "./inline-widgets.js";

type SpatialSelector = Extract<AnchorSelector, { kind: "spatial_region" }>;

const CORNER: PopoverAnchorCoords = { left: 24, top: 44, width: 0, height: 0 };

export const MARKER_SELECTOR =
  ".af-spatial-box, .af-spatial-box-hit, .af-spatial-tag, .af-spatial-pin-group";

export interface RegionCommentsHost {
  root: HTMLElement;
  popoverHost: HTMLElement;
  props(): ViewerProps;
  /** Screen box of a saved comment's anchor; `null` puts its card in the corner. */
  threadAnchor(detail: FeedbackDetail): PopoverAnchorCoords | null;
  anchorLabel?(detail: FeedbackDetail): string | undefined;
  redrawMarkers(): void;
  /** Client rect of the surface that regions on `page` are drawn on; an unpaged document uses `null`. */
  surfaceBounds(page: number | null): DOMRect | null;
  regionDrawn(page: number | null, geometry: Geometry2D): void;
}

/**
 * Region commenting shared by the PDF and image viewers: the right-click menu, region drags
 * (armed from the menu, or with Shift), and the floating composer and thread card, whose
 * dragged offset is kept per comment while the document scrolls, zooms or updates.
 */
export function createRegionComments(host: RegionCommentsHost) {
  const { root, popoverHost } = host;
  let armed = false;
  let drawing: {
    page: number | null;
    clientX: number;
    clientY: number;
    start: { x: number; y: number };
    current: { x: number; y: number };
  } | null = null;
  /** A handle of the draft region being dragged: the edges it moves and the region so far. */
  let resizing: { page: number | null; edges: string; rect: NormRect } | null = null;
  /** The click that ends a region drag is part of the drag, not a click away from its composer. */
  let regionDragEnded = false;
  let draft: DraftAnchorInput | null = null;
  let draftComplete: Promise<DraftAnchorInput> | null = null;
  let draftAnchor: (() => PopoverAnchorCoords) | null = null;
  let clickAnchor: PopoverAnchorCoords | null = null;
  let draftBody = "";
  const replyDrafts = new Map<ThreadId, string>();
  const dragOffsets = new Map<string, PopoverDragOffset>();

  const holdsText = (): boolean => draft !== null && draftBody.trim().length > 0;

  const selectedDetail = (): FeedbackDetail | undefined => {
    const { threads, selectedThreadId } = host.props();
    return selectedThreadId
      ? threads.find((t) => t.item.id === selectedThreadId)
      : undefined;
  };

  const dragKey = (): string | null =>
    draft ? "draft" : host.props().selectedThreadId;
  const dragOffset = (): PopoverDragOffset | null => {
    const key = dragKey();
    return key ? dragOffsets.get(key) ?? null : null;
  };

  function anchor(): PopoverAnchorCoords {
    if (draft) return clickAnchor ?? draftAnchor?.() ?? CORNER;
    const detail = selectedDetail();
    return (detail && host.threadAnchor(detail)) ?? CORNER;
  }

  function reposition(): void {
    const card = popoverHost.querySelector(".af-popover-card") as HTMLElement | null;
    if (!card) return;
    positionFloatingPopover(card, anchor(), { dragOffset: dragOffset() });
  }

  const detachCardDrag = attachCardDragBehavior(popoverHost, {
    onCardMove: (card) => {
      const key = dragKey();
      if (key) dragOffsets.set(key, dragOffsetFrom(anchor(), card));
      reposition();
    },
  });

  function render(): void {
    const props = host.props();
    const activeEl =
      typeof document !== "undefined" ? document.activeElement : null;
    const focused = (cls: string) =>
      activeEl?.classList.contains(cls) && popoverHost.contains(activeEl)
        ? activeEl
        : null;
    const hadDraftFocus = Boolean(focused("af-inline-textarea"));
    const replyThreadId =
      (focused("af-inline-reply-input")?.closest("[data-thread-id]") as HTMLElement | null)
        ?.dataset.threadId ?? null;

    clearChildren(popoverHost);

    if (draft) {
      const card = renderCommentComposer({
        draft: draftComplete ?? draft,
        initialBody: draftBody,
        onBodyChange: (b) => {
          draftBody = b;
        },
        onSubmitted: clearDraft,
        onCancel: clearDraft,
        callbacks: props.callbacks,
        floating: true,
      });
      popoverHost.appendChild(card);
      reposition();
      if (hadDraftFocus) {
        focusNoScroll(card.querySelector(".af-inline-textarea") as HTMLTextAreaElement | null);
      }
      return;
    }

    const detail = selectedDetail();
    if (!detail) return;
    const id = detail.item.id;
    const card = renderThreadCard({
      detail,
      anchorLabel: host.anchorLabel?.(detail),
      expanded: true,
      selected: true,
      floating: true,
      initialReplyText: replyDrafts.get(id) ?? "",
      onReplyTextChange: (t) => replyDrafts.set(id, t),
      onClosePopover: () => props.callbacks.onSelectThread(null),
      callbacks: props.callbacks,
    });
    popoverHost.appendChild(card);
    reposition();
    if (replyThreadId === id) {
      focusNoScroll(card.querySelector(".af-inline-reply-input") as HTMLTextAreaElement | null);
    }
  }

  /**
   * Opens the composer for `next`; its card sits at `click`, or at `anchorOf()` once the
   * document moves. Save submits `complete` once it resolves, if given.
   */
  function openDraft(
    next: DraftAnchorInput,
    anchorOf: (() => PopoverAnchorCoords) | null,
    click: PopoverAnchorCoords | null = null,
    complete: Promise<DraftAnchorInput> | null = null
  ): void {
    if (holdsText()) return;
    draft = next;
    draftComplete = complete;
    draftAnchor = anchorOf;
    clickAnchor = click;
    draftBody = "";
    dragOffsets.delete("draft");
    host.props().callbacks.onStartDraftAnchor(next);
    host.redrawMarkers();
    render();
  }

  function select(id: ThreadId): void {
    if (holdsText()) return;
    draft = null;
    host.props().callbacks.onSelectThread(id);
  }

  function startWholeFileDraft(): void {
    const props = host.props();
    openDraft({ target: props.target, selector: { kind: "whole_artifact" } }, null, CORNER);
  }

  function clearDraft(): void {
    draft = null;
    draftComplete = null;
    draftAnchor = null;
    clickAnchor = null;
    draftBody = "";
    dragOffsets.delete("draft");
    host.redrawMarkers();
    render();
  }

  function arm(): void {
    if (holdsText()) return;
    try {
      window.getSelection()?.removeAllRanges?.();
    } catch {
      // Ignore selection clear failures
    }
    armed = true;
    root.classList.add("af-region-mode");
  }

  function disarm(): void {
    if (!armed) return;
    armed = false;
    root.classList.remove("af-region-mode");
  }

  function startResize(e: MouseEvent, page: number | null, edges: string, rect: NormRect): void {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    resizing = { page, edges, rect };
  }

  function resizeTo(e: MouseEvent): void {
    const r = resizing!;
    const bounds = host.surfaceBounds(r.page);
    if (!bounds) return;
    const p = pointFromClientCoords(e.clientX, e.clientY, bounds);
    let [x0, y0, x1, y1] = [r.rect.x, r.rect.y, r.rect.x + r.rect.w, r.rect.y + r.rect.h];
    if (r.edges.includes("w")) x0 = p.x;
    if (r.edges.includes("e")) x1 = p.x;
    if (r.edges.includes("n")) y0 = p.y;
    if (r.edges.includes("s")) y1 = p.y;
    r.rect = rectFromDragPoints(x0, y0, x1, y1);
    // A drag past the opposite edge flips the region; the handle then moves the other edge.
    if (x1 < x0) r.edges = r.edges.replace(/[we]/, (c) => (c === "w" ? "e" : "w"));
    if (y1 < y0) r.edges = r.edges.replace(/[ns]/, (c) => (c === "n" ? "s" : "n"));
    host.redrawMarkers();
  }

  function endResize(): void {
    const { page, rect } = resizing!;
    resizing = null;
    regionDragEnded = true;
    // Reopening the draft takes new crops and nearby text; what was typed stays.
    const body = draftBody;
    draftBody = "";
    host.regionDrawn(page, { kind: "rect", ...rect });
    draftBody = body;
    render();
  }

  const onWindowMouseMove = (e: MouseEvent) => {
    if (resizing) {
      resizeTo(e);
      return;
    }
    if (!drawing) return;
    const bounds = host.surfaceBounds(drawing.page);
    if (!bounds) return;
    drawing.current = pointFromClientCoords(e.clientX, e.clientY, bounds);
    host.redrawMarkers();
  };

  const onWindowMouseUp = (e: MouseEvent) => {
    if (resizing) {
      endResize();
      return;
    }
    const d = drawing;
    if (!d) return;
    drawing = null;
    disarm();
    const bounds = host.surfaceBounds(d.page);
    if (bounds && isSignificantDrag(d.clientX, d.clientY, e.clientX, e.clientY, 6)) {
      regionDragEnded = true;
      const end = pointFromClientCoords(e.clientX, e.clientY, bounds);
      const r = rectFromDragPoints(d.start.x, d.start.y, end.x, end.y);
      host.regionDrawn(d.page, { kind: "rect", ...r });
    } else {
      host.redrawMarkers();
    }
  };

  const onWindowMouseDown = () => {
    regionDragEnded = false;
  };

  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && armed) {
      e.preventDefault();
      e.stopPropagation();
      disarm();
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("mousedown", onWindowMouseDown, true);
    window.addEventListener("mousemove", onWindowMouseMove);
    window.addEventListener("mouseup", onWindowMouseUp);
    window.addEventListener("keydown", onWindowKeyDown);
  }
  root.addEventListener("af-clear-inline-draft", clearDraft);

  return {
    get draft() {
      return draft;
    },
    /** True while a region drag is armed or in progress. */
    get regionMode() {
      return armed || drawing !== null;
    },
    get armed() {
      return armed;
    },
    /** Starts drawing a region on `page` if the press asks for one (armed, or Shift held). */
    beginRegion(e: MouseEvent, page: number | null): boolean {
      if (e.button !== 0 || !(armed || e.shiftKey) || holdsText()) return false;
      const bounds = host.surfaceBounds(page);
      if (!bounds) return false;
      e.preventDefault();
      const start = pointFromClientCoords(e.clientX, e.clientY, bounds);
      drawing = { page, clientX: e.clientX, clientY: e.clientY, start, current: start };
      host.redrawMarkers();
      return true;
    },
    /** Draws the saved and draft regions on `page` (`null`: anywhere) and the region being drawn. */
    drawMarkers(svg: SVGSVGElement, tags: HTMLElement, page: number | null): void {
      const props = host.props();
      const onPage = (sel: AnchorSelector): sel is SpatialSelector =>
        sel.kind === "spatial_region" && (page === null || sel.page === page);
      for (const detail of props.threads) {
        const sel = getEffectiveSelector(detail);
        if (!onPage(sel)) continue;
        const geom = clampGeometry2D(sel.geometry);
        const cls = `af-spatial-${markerSlug(detail)} ${props.selectedThreadId === detail.item.id ? "is-selected" : ""}`;
        const onClick = (e: Event) => {
          e.stopPropagation();
          select(detail.item.id);
        };
        if (geom.kind === "rect") {
          const number =
            props.callbacks.threadNumber?.(detail.item.id) ??
            threadNumber(props.threads, detail.item.id);
          const box = { x: geom.x, y: geom.y, width: geom.w, height: geom.h };
          svg.appendChild(svgEl("rect", { ...box, className: "af-spatial-box-hit", onClick }));
          svg.appendChild(svgEl("rect", { ...box, className: `af-spatial-box ${cls}`, onClick }));
          const tag = el(
            "button",
            {
              type: "button",
              className: `af-spatial-tag ${cls}`,
              title: `Open comment #${number}`,
              style: {
                left: `${(geom.x * 100).toFixed(4)}%`,
                top: `${(geom.y * 100).toFixed(4)}%`,
              },
              onMouseDown: (e: Event) => e.stopPropagation(),
              onClick,
            },
            `#${number}`
          );
          if (geom.y < 0.05) tag.classList.add("is-inside-top");
          tags.appendChild(tag);
        } else {
          svg.appendChild(
            svgEl(
              "g",
              { className: `af-spatial-pin-group ${cls}`, onClick },
              svgEl("circle", { cx: geom.x, cy: geom.y, r: "0.015", className: "af-spatial-pin-halo" }),
              svgEl("circle", { cx: geom.x, cy: geom.y, r: "0.008", className: "af-spatial-pin-dot" })
            )
          );
        }
      }

      if (draft && onPage(draft.selector)) {
        const geom: Geometry2D =
          resizing && resizing.page === page
            ? { kind: "rect", ...resizing.rect }
            : clampGeometry2D(draft.selector.geometry);
        if (geom.kind === "rect") {
          for (const edges of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) {
            const x = edges.includes("w") ? geom.x : edges.includes("e") ? geom.x + geom.w : geom.x + geom.w / 2;
            const y = edges.includes("n") ? geom.y : edges.includes("s") ? geom.y + geom.h : geom.y + geom.h / 2;
            tags.appendChild(
              el("div", {
                className: `af-spatial-handle af-spatial-handle-${edges}`,
                title: "Drag to resize",
                style: { left: `${(x * 100).toFixed(4)}%`, top: `${(y * 100).toFixed(4)}%` },
                onMouseDown: (e: Event) => startResize(e as MouseEvent, page, edges, geom),
                onClick: (e: Event) => e.stopPropagation(),
              })
            );
          }
        }
        svg.appendChild(
          geom.kind === "rect"
            ? svgEl("rect", {
                x: geom.x,
                y: geom.y,
                width: geom.w,
                height: geom.h,
                className: "af-spatial-box af-spatial-draft",
              })
            : svgEl("circle", {
                cx: geom.x,
                cy: geom.y,
                r: "0.012",
                className: "af-spatial-pin-dot af-spatial-draft",
              })
        );
      }

      if (drawing && drawing.page === page) {
        const { start, current } = drawing;
        const r = rectFromDragPoints(start.x, start.y, current.x, current.y);
        svg.appendChild(
          svgEl("rect", { x: r.x, y: r.y, width: r.w, height: r.h, className: "af-spatial-marquee" })
        );
      }
    },
    /**
     * Opens the right-click menu; `addComment` comments where it was opened, and selected
     * `copyText` adds `Copy`.
     */
    contextMenu(
      e: MouseEvent,
      addComment: (click: PopoverAnchorCoords) => void,
      copyText = ""
    ): void {
      if ((e.target as HTMLElement | null)?.closest?.(".af-popover-card")) return;
      e.preventDefault();
      if (armed) {
        disarm();
        return;
      }
      const click = { left: e.clientX, top: e.clientY, width: 0, height: 0 };
      const region = { label: "Add Feedback Comment on Region...", onSelect: arm };
      const comment = { label: "Add Feedback Comment", onSelect: () => addComment(click) };
      const whole = { label: "Add Feedback Comment on Whole File", onSelect: startWholeFileDraft };
      const copy = { label: "Copy", onSelect: () => void copyTextToClipboard(copyText) };
      openContextMenu(
        e.clientX,
        e.clientY,
        [...(copyText ? [copy] : []), comment, region, whole]
      );
    },
    render,
    reposition,
    openDraft,
    /**
     * Opens the composer for a region at once; its crops from `source` (`width`×`height`
     * pixels) are encoded meanwhile, and Save waits for them.
     */
    openRegionDraft(
      region: RegionInput,
      source: CropSource | null,
      width: number,
      height: number,
      anchorOf: () => PopoverAnchorCoords,
      click: PopoverAnchorCoords | null = null
    ): void {
      if (holdsText()) return;
      const next = regionDraft(host.props().target, region);
      openDraft(next, anchorOf, click, withCrops(next, region.geometry, source, width, height));
    },
    clearDraft,
    /** Repositions the card after the document scrolled or zoomed under it. */
    documentMoved(): void {
      clickAnchor = null;
      reposition();
    },
    startWholeFileDraft,
    select,
    /** Closes the composer or card after a click elsewhere, unless it holds unsaved text. */
    clickAway(): void {
      if (regionDragEnded) {
        regionDragEnded = false;
        return;
      }
      const props = host.props();
      if (draft !== null) {
        if (holdsText()) return;
        clearDraft();
        props.callbacks.onSelectThread(null);
        return;
      }
      if (props.selectedThreadId) {
        const liveReply = popoverHost.querySelector(".af-inline-reply-input") as HTMLTextAreaElement | null;
        const reply = liveReply
          ? liveReply.value
          : replyDrafts.get(props.selectedThreadId) ?? "";
        if (reply.trim().length > 0) return;
        props.callbacks.onSelectThread(null);
      }
    },
    /** Forgets drafts and card offsets when another document is loaded. */
    reset(): void {
      draft = null;
      draftComplete = null;
      draftAnchor = null;
      clickAnchor = null;
      draftBody = "";
      dragOffsets.clear();
      disarm();
    },
    destroy(): void {
      detachCardDrag();
      if (typeof window !== "undefined") {
        window.removeEventListener("mousedown", onWindowMouseDown, true);
        window.removeEventListener("mousemove", onWindowMouseMove);
        window.removeEventListener("mouseup", onWindowMouseUp);
        window.removeEventListener("keydown", onWindowKeyDown);
      }
      root.removeEventListener("af-clear-inline-draft", clearDraft);
    },
  };
}

type CropSource = HTMLCanvasElement | HTMLImageElement;
type Crop = { bytes: Uint8Array; width: number; height: number };

async function capturePngCrop(
  source: CropSource,
  region: CropPixelRegion
): Promise<Crop | null> {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = region.outWidth;
    canvas.height = region.outHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx || typeof canvas.toBlob !== "function") return null;
    ctx.drawImage(
      source,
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

export interface RegionInput {
  page: number | null;
  geometry: Geometry2D;
  viewport: ViewportInfo;
  nearby_text: string | null;
}

function regionDraft(target: ArtifactTarget, region: RegionInput): DraftAnchorInput {
  return {
    target,
    selector: {
      kind: "spatial_region",
      diff_side: null,
      snapshot: null,
      context_snapshot: null,
      outline_path: [],
      ...region,
    },
  };
}

/**
 * `draft` with PNG crops taken from `source` (`width`×`height` pixels): the region itself and,
 * unless it covers most of the surface, its surroundings. Both are drawn from `source` before
 * this returns; only the encoding is asynchronous.
 */
function withCrops(
  draft: DraftAnchorInput,
  geometry: Geometry2D,
  source: CropSource | null,
  width: number,
  height: number
): Promise<DraftAnchorInput> {
  const canCrop =
    source !== null && typeof document !== "undefined" && width >= 1 && height >= 1;
  if (!canCrop) return Promise.resolve(draft);
  const areaRatio = geometry.kind === "rect" ? geometry.w * geometry.h : 0.05;
  return Promise.all([
    capturePngCrop(source, computeCropPixelRegion(geometry, width, height)),
    areaRatio < 0.55
      ? capturePngCrop(source, computeContextCropPixelRegion(geometry, width, height))
      : null,
  ]).then(([tight, context]) => ({
    ...draft,
    snapshotBytes: tight?.bytes,
    snapshotMeta: tight ? { width: tight.width, height: tight.height } : undefined,
    contextSnapshotBytes: context?.bytes,
    contextSnapshotMeta: context
      ? { width: context.width, height: context.height }
      : undefined,
  }));
}
