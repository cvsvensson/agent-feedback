import type {
  ArtifactTarget,
  FeedbackDetail,
  Geometry2D,
  ThreadId,
  ViewportInfo,
} from "@agent-feedback/protocol";
import type { DraftAnchorInput, ViewerProps } from "@agent-feedback/protocol";
import {
  computeContextCropPixelRegion,
  computeCropPixelRegion,
  type CropPixelRegion,
} from "../core/spatial.js";
import { clearChildren, focusNoScroll } from "../ui/dom.js";
import {
  attachCardDragBehavior,
  type PopoverAnchorCoords,
  type PopoverDragOffset,
  positionFloatingPopover,
} from "../ui/popover.js";
import {
  renderCommentComposer,
  renderThreadCard,
} from "./inline-widgets.js";

const CORNER: PopoverAnchorCoords = { left: 24, top: 44, width: 0, height: 0 };

export interface RegionCommentsHost {
  popoverHost: HTMLElement;
  props(): ViewerProps;
  /** Screen box of a saved comment's anchor; `null` puts its card in the corner. */
  threadAnchor(detail: FeedbackDetail): PopoverAnchorCoords | null;
  anchorLabel?(detail: FeedbackDetail): string | undefined;
  redrawMarkers(): void;
}

export type RegionComments = ReturnType<typeof createRegionComments>;

/**
 * The floating composer and thread card of a viewer whose comments sit on regions of a
 * document: draft and reply text, card placement next to the anchor, and card dragging,
 * whose offset is kept per comment while the document scrolls, zooms or updates.
 */
export function createRegionComments(host: RegionCommentsHost) {
  const { popoverHost } = host;
  let draft: DraftAnchorInput | null = null;
  let draftAnchor: (() => PopoverAnchorCoords) | null = null;
  let clickAnchor: PopoverAnchorCoords | null = null;
  let draftBody = "";
  const replyDrafts = new Map<ThreadId, string>();
  const dragOffsets = new Map<string, PopoverDragOffset>();
  let placement: "above" | "below" = "below";
  let detachCardDrag: (() => void) | null = null;

  const selectedDetail = (): FeedbackDetail | undefined => {
    const { threads, selectedThreadId } = host.props();
    return selectedThreadId
      ? threads.find((t) => t.item.id === selectedThreadId)
      : undefined;
  };

  const dragKey = (): string | null =>
    draft ? "draft" : host.props().selectedThreadId;

  function anchor(): PopoverAnchorCoords {
    if (draft) return clickAnchor ?? draftAnchor?.() ?? CORNER;
    const detail = selectedDetail();
    return (detail && host.threadAnchor(detail)) ?? CORNER;
  }

  function reposition(): void {
    const card = popoverHost.querySelector(".af-popover-card") as HTMLElement | null;
    if (!card) return;
    const key = dragKey();
    placement = positionFloatingPopover(card, anchor(), {
      dragOffset: key ? dragOffsets.get(key) ?? null : null,
    }).placement;
  }

  function bindCardDrag(card: HTMLElement, key: string): void {
    detachCardDrag?.();
    detachCardDrag = attachCardDragBehavior(card, {
      getDragOffset: () => dragOffsets.get(key) ?? null,
      getCurrentPlacement: () => placement,
      onDragOffsetChange: (offset) => {
        dragOffsets.set(key, offset);
        reposition();
      },
    });
  }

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

    detachCardDrag?.();
    detachCardDrag = null;
    clearChildren(popoverHost);

    if (draft) {
      const card = renderCommentComposer({
        draft,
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
      bindCardDrag(card, "draft");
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
      readonly: props.readonly,
      floating: true,
      initialReplyText: replyDrafts.get(id) ?? "",
      onReplyTextChange: (t) => replyDrafts.set(id, t),
      onClosePopover: () => props.callbacks.onSelectThread(null),
      callbacks: props.callbacks,
    });
    popoverHost.appendChild(card);
    reposition();
    bindCardDrag(card, id);
    if (replyThreadId === id) {
      focusNoScroll(card.querySelector(".af-inline-reply-input") as HTMLTextAreaElement | null);
    }
  }

  /** Opens the composer for `next`; its card sits at `click`, or at `anchorOf()` once the document moves. */
  function openDraft(
    next: DraftAnchorInput,
    anchorOf: (() => PopoverAnchorCoords) | null,
    click: PopoverAnchorCoords | null = null
  ): void {
    draft = next;
    draftAnchor = anchorOf;
    clickAnchor = click;
    draftBody = "";
    dragOffsets.delete("draft");
    host.props().callbacks.onStartDraftAnchor(next);
    host.redrawMarkers();
    render();
  }

  function clearDraft(): void {
    draft = null;
    draftAnchor = null;
    clickAnchor = null;
    draftBody = "";
    dragOffsets.delete("draft");
    host.redrawMarkers();
    render();
  }

  return {
    get draft() {
      return draft;
    },
    render,
    reposition,
    openDraft,
    clearDraft,
    /** Repositions the card after the document scrolled or zoomed under it. */
    documentMoved(): void {
      clickAnchor = null;
      reposition();
    },
    startWholeFileDraft(): void {
      const props = host.props();
      if (props.readonly) return;
      openDraft({ target: props.target, selector: { kind: "whole_artifact" } }, null, CORNER);
    },
    select(id: ThreadId): void {
      draft = null;
      host.props().callbacks.onSelectThread(id);
    },
    /** Closes the composer or card after a click elsewhere, unless it holds unsaved text. */
    clickAway(): void {
      const props = host.props();
      if (draft !== null) {
        const liveTa = popoverHost.querySelector(".af-inline-textarea") as HTMLTextAreaElement | null;
        if ((liveTa ? liveTa.value : draftBody).trim().length > 0) return;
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
      draftAnchor = null;
      clickAnchor = null;
      draftBody = "";
      dragOffsets.clear();
    },
    destroy(): void {
      detachCardDrag?.();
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

/**
 * A region draft with PNG crops taken from `source` (`width`×`height` pixels): the region
 * itself and, unless it covers most of the surface, its surroundings.
 */
export async function regionDraft(
  target: ArtifactTarget,
  region: {
    page: number | null;
    geometry: Geometry2D;
    viewport: ViewportInfo;
    nearby_text: string | null;
  },
  source: CropSource | null,
  width: number,
  height: number
): Promise<DraftAnchorInput> {
  const { geometry } = region;
  const canCrop =
    source !== null && typeof document !== "undefined" && width >= 1 && height >= 1;
  const tight = canCrop
    ? await capturePngCrop(source, computeCropPixelRegion(geometry, width, height))
    : null;
  const areaRatio = geometry.kind === "rect" ? geometry.w * geometry.h : 0.05;
  const context =
    canCrop && areaRatio < 0.55
      ? await capturePngCrop(
          source,
          computeContextCropPixelRegion(geometry, width, height)
        )
      : null;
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
    snapshotBytes: tight?.bytes,
    snapshotMeta: tight ? { width: tight.width, height: tight.height } : undefined,
    contextSnapshotBytes: context?.bytes,
    contextSnapshotMeta: context
      ? { width: context.width, height: context.height }
      : undefined,
  };
}
