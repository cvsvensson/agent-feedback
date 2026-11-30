import { el } from "./dom.js";

export interface PopoverAnchorCoords {
  /** Anchor coordinates relative to `container`'s content/viewport box (px). */
  left: number;
  top: number;
  width?: number;
  height?: number;
}

/**
 * Positions a floating popover card cleanly near `(left, top)` inside `container`,
 * keeping it clamped inside visible bounds without clipping off edges.
 */
export function positionFloatingPopover(
  popover: HTMLElement,
  container: HTMLElement,
  anchor: PopoverAnchorCoords,
  options?: { maxWidth?: number; offsetPx?: number }
): void {
  const maxWidth = options?.maxWidth ?? 340;
  const offsetPx = options?.offsetPx ?? 10;

  const containerWidth = container.clientWidth || 800;
  const containerHeight = container.clientHeight || 600;
  const scrollLeft = container.scrollLeft || 0;
  const scrollTop = container.scrollTop || 0;

  const cardWidth = Math.min(maxWidth, Math.max(220, containerWidth - 24));
  const estHeight = popover.offsetHeight || 220;

  let left = anchor.left + (anchor.width ?? 0) + offsetPx;
  if (left + cardWidth > scrollLeft + containerWidth - 12) {
    left = anchor.left - cardWidth - offsetPx;
  }
  if (left < scrollLeft + 12) {
    left = Math.max(
      scrollLeft + 12,
      Math.min(anchor.left, scrollLeft + containerWidth - cardWidth - 12)
    );
  }

  let top = anchor.top;
  if (top + estHeight > scrollTop + containerHeight - 12) {
    top = Math.max(scrollTop + 12, scrollTop + containerHeight - estHeight - 12);
  }
  if (top < scrollTop + 12) {
    top = scrollTop + 12;
  }

  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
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
