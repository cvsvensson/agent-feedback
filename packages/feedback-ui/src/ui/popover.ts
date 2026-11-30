import { el } from "./dom.js";

export interface PopoverAnchorCoords {
  /** Anchor coordinates relative to the viewport (`clientX` / `getBoundingClientRect()`, px). */
  left: number;
  top: number;
  width?: number;
  height?: number;
}

export interface PositionedPopoverCoords {
  left: number;
  top: number;
}

/**
 * Positions a viewport-anchored floating popover (`position: fixed; z-index: 1000`)
 * right next to `(anchor.left, anchor.top)`, clamped inside `window.innerWidth x window.innerHeight`
 * with 12px padding so it never overflows off-screen or scrolls the document.
 */
export function positionFloatingPopover(
  popover: HTMLElement,
  anchor: PopoverAnchorCoords,
  options?: { maxWidth?: number; offsetPx?: number; paddingPx?: number }
): PositionedPopoverCoords {
  const maxWidth = options?.maxWidth ?? 340;
  const offsetPx = options?.offsetPx ?? 10;
  const pad = options?.paddingPx ?? 12;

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
  const estHeight = popover.offsetHeight > 0 ? popover.offsetHeight : 220;

  let left = anchor.left + (anchor.width ?? 0) + offsetPx;
  if (left + cardWidth > viewportWidth - pad) {
    left = anchor.left - cardWidth - offsetPx;
  }
  const maxLeft = Math.max(pad, viewportWidth - cardWidth - pad);
  left = Math.max(pad, Math.min(left, maxLeft));

  let top = anchor.top;
  if (top + estHeight > viewportHeight - pad) {
    top = viewportHeight - estHeight - pad;
  }
  const maxTop = Math.max(pad, viewportHeight - estHeight - pad);
  top = Math.max(pad, Math.min(top, maxTop));

  const roundedLeft = Math.round(left);
  const roundedTop = Math.round(top);
  popover.style.position = "fixed";
  popover.style.zIndex = "1000";
  popover.style.left = `${roundedLeft}px`;
  popover.style.top = `${roundedTop}px`;
  return { left: roundedLeft, top: roundedTop };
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
 * Displays a compact floating right-click context menu (e.g., `"Add Comment"`)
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
    const mw = menu.offsetWidth || 140;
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
