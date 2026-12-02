import { el } from "./dom.js";

export interface PopoverAnchorCoords {
  /** Anchor coordinates relative to the viewport (`clientX` / `getBoundingClientRect()`, px). */
  left: number;
  top: number;
  width?: number;
  height?: number;
}

export interface PopoverDragOffset {
  dx: number;
  dy: number;
  placement?: "above" | "below";
}

export interface PositionedPopoverCoords {
  left: number;
  top: number;
  placement: "above" | "below";
}

export interface PositionPopoverOptions {
  maxWidth?: number;
  gapPx?: number;
  paddingPx?: number;
  minTopPx?: number;
  dragOffset?: PopoverDragOffset | null;
}

/**
 * Positions a viewport-anchored floating popover (`position: fixed; z-index: 1000`)
 * smartly above or below the target rect using real rendered `offsetHeight` while
 * clearing the 32px top strip (`top >= 40px`) and preserving persistent `(dx, dy)` drag offsets.
 */
export function positionFloatingPopover(
  popover: HTMLElement,
  anchor: PopoverAnchorCoords,
  options?: PositionPopoverOptions
): PositionedPopoverCoords {
  const maxWidth = options?.maxWidth ?? 340;
  const gap = options?.gapPx ?? 8;
  const pad = options?.paddingPx ?? 12;
  const minTop = options?.minTopPx ?? 40;

  const viewportWidth =
    typeof window !== "undefined" && window.innerWidth > 0
      ? window.innerWidth
      : 1280;
  const viewportHeight =
    typeof window !== "undefined" && window.innerHeight > 0
      ? window.innerHeight
      : 800;

  const maxAllowedWidth = Math.max(220, viewportWidth - pad * 2);
  const measuredWidth = popover.offsetWidth > 0 ? popover.offsetWidth : maxWidth;
  const cardWidth = Math.min(measuredWidth, maxAllowedWidth);
  const cardHeight = popover.offsetHeight > 0 ? popover.offsetHeight : 220;

  const targetTop = anchor.top;
  const targetH = Math.max(0, anchor.height ?? 0);
  const targetBottom = targetTop + targetH;

  const maxLeft = Math.max(pad, viewportWidth - cardWidth - pad);
  const baseLeft = Math.max(pad, Math.min(anchor.left, maxLeft));

  const maxBottom = Math.max(minTop, viewportHeight - pad);
  const spaceBelow = maxBottom - Math.max(minTop, targetBottom) - gap;
  const spaceAbove = Math.min(maxBottom, targetTop) - minTop - gap;

  const lockedPlacement = options?.dragOffset?.placement;
  let placement: "above" | "below";
  if (lockedPlacement) {
    placement = lockedPlacement;
  } else if (spaceBelow >= cardHeight) {
    placement = "below";
  } else if (spaceAbove >= cardHeight) {
    placement = "above";
  } else {
    placement = spaceAbove > spaceBelow ? "above" : "below";
  }

  let baseTop: number;
  if (placement === "below") {
    baseTop =
      spaceBelow >= cardHeight
        ? targetBottom + gap
        : Math.max(minTop, maxBottom - cardHeight);
  } else {
    baseTop =
      spaceAbove >= cardHeight
        ? targetTop - gap - cardHeight
        : minTop;
  }

  const dx = options?.dragOffset?.dx ?? 0;
  const dy = options?.dragOffset?.dy ?? 0;
  const maxTop = Math.max(minTop, maxBottom - cardHeight);

  const left = Math.max(pad, Math.min(baseLeft + dx, maxLeft));
  const top = Math.max(minTop, Math.min(baseTop + dy, maxTop));

  const roundedLeft = Math.round(left);
  const roundedTop = Math.round(top);
  popover.style.position = "fixed";
  popover.style.zIndex = "1000";
  popover.style.left = `${roundedLeft}px`;
  popover.style.top = `${roundedTop}px`;
  return { left: roundedLeft, top: roundedTop, placement };
}

const NON_DRAG_SELECTOR =
  "textarea, input, select, button, a, .af-comment-body, .af-source-hint-chip, [data-no-drag='true']";

export interface CardDragOptions {
  getDragOffset: () => PopoverDragOffset | null;
  getCurrentPlacement: () => "above" | "below";
  onDragOffsetChange: (offset: PopoverDragOffset) => void;
}

/**
 * Makes the floating cards in `host` draggable by their 26px drag header and any
 * non-interactive padding or footer, while keeping text selection in `.af-comment-body` and
 * all controls clickable. A drag outlives the card being redrawn.
 */
export function attachCardDragBehavior(
  host: HTMLElement,
  opts: CardDragOptions
): () => void {
  let activeCleanup: (() => void) | null = null;

  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      typeof target?.closest !== "function" ||
      !target.closest(".af-popover-card") ||
      target.closest(NON_DRAG_SELECTOR)
    ) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const initial = opts.getDragOffset();
    const baseDx = initial?.dx ?? 0;
    const baseDy = initial?.dy ?? 0;
    const lockedPlacement = initial?.placement ?? opts.getCurrentPlacement();

    host.classList.add("is-dragging");

    const onWindowMouseMove = (moveEv: MouseEvent) => {
      opts.onDragOffsetChange({
        dx: baseDx + (moveEv.clientX - startClientX),
        dy: baseDy + (moveEv.clientY - startClientY),
        placement: lockedPlacement,
      });
    };

    const cleanup = () => {
      host.classList.remove("is-dragging");
      if (typeof window !== "undefined") {
        window.removeEventListener("mousemove", onWindowMouseMove);
        window.removeEventListener("mouseup", cleanup);
        window.removeEventListener("blur", cleanup);
      }
      if (activeCleanup === cleanup) {
        activeCleanup = null;
      }
    };

    activeCleanup = cleanup;
    if (typeof window !== "undefined") {
      window.addEventListener("mousemove", onWindowMouseMove);
      window.addEventListener("mouseup", cleanup);
      window.addEventListener("blur", cleanup);
    }
  };

  // Capture: cards stop mousedown from reaching the document below them.
  host.addEventListener("mousedown", onMouseDown, true);
  return () => {
    host.removeEventListener("mousedown", onMouseDown, true);
    activeCleanup?.();
  };
}

/**
 * Copies selected text to the system clipboard using `navigator.clipboard.writeText`
 * with a legacy `execCommand("copy")` fallback for restricted webview contexts.
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (!text) return;
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // Fall back to execCommand below when Clipboard API rejects inside webviews.
  }

  if (
    typeof document !== "undefined" &&
    typeof (document as Document & { execCommand?: (cmd: string) => boolean })
      .execCommand === "function"
  ) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "-9999px";
    document.body?.appendChild(ta);
    ta.select?.();
    try {
      (
        document as Document & { execCommand: (cmd: string) => boolean }
      ).execCommand("copy");
    } finally {
      ta.remove();
    }
  }
}

export interface ContextMenuItem {
  label: string;
  onSelect: () => void;
}

export interface ContextMenuHandle {
  close(): void;
}

/**
 * Displays a compact floating right-click context menu (e.g., `"Add Feedback Comment"`)
 * positioned cleanly near `(clientX, clientY)` and auto-dismissed on click-away or Escape.
 */
export function openContextMenu(
  clientX: number,
  clientY: number,
  items: readonly ContextMenuItem[]
): ContextMenuHandle {
  const existing =
    typeof document !== "undefined"
      ? document.querySelector(".af-context-menu")
      : null;
  existing?.remove();

  let closed = false;
  const menu = el("div", {
    className: "af-context-menu",
    role: "menu",
    style: {
      left: `${Math.round(clientX)}px`,
      top: `${Math.round(clientY)}px`,
    },
  });

  const close = () => {
    if (closed) return;
    closed = true;
    menu.remove();
    if (typeof window !== "undefined") {
      window.removeEventListener("mousedown", onWindowMouseDown, true);
      window.removeEventListener("keydown", onWindowKeyDown, true);
      window.removeEventListener("blur", close);
    }
  };

  for (const item of items) {
    menu.appendChild(
      el(
        "button",
        {
          type: "button",
          className: "af-context-menu-item",
          role: "menuitem",
          onClick: (e: Event) => {
            e.stopPropagation();
            close();
            item.onSelect();
          },
        },
        item.label
      )
    );
  }

  const onWindowMouseDown = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) {
      close();
    }
  };
  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  if (typeof document !== "undefined" && document.body) {
    document.body.appendChild(menu);
    // Clamp inside viewport after layout
    const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const mw = menu.offsetWidth || 160;
    const mh = menu.offsetHeight || 36;
    if (clientX + mw > vw - 8) {
      menu.style.left = `${Math.max(8, vw - mw - 8)}px`;
    }
    if (clientY + mh > vh - 8) {
      menu.style.top = `${Math.max(8, vh - mh - 8)}px`;
    }
  }

  if (typeof window !== "undefined") {
    window.addEventListener("mousedown", onWindowMouseDown, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("blur", close);
  }

  return { close };
}
