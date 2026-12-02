/**
 * Text selection in pdf.js text layers, done as pdf.js's own viewer does it (`TextLayerBuilder`
 * in `pdfjs-dist/web/pdf_viewer.mjs`, not imported because it brings the whole viewer along).
 * Each layer ends in an `endOfContent` element. While selecting, it covers the layer and sits
 * right after the selection's moving end, so a pointer over empty space extends the selection
 * to the nearest text instead of to the end of the layer.
 */
export function createTextLayerSelection(layers: () => Iterable<HTMLElement>) {
  const ends = new WeakMap<HTMLElement, HTMLElement>();
  let listening: AbortController | null = null;
  let pointerDown = false;
  let prevRange: Range | null = null;
  let isFirefox: boolean | undefined;

  function reset(layer: HTMLElement): void {
    const end = ends.get(layer);
    if (!end) return;
    layer.append(end);
    end.style.width = "";
    end.style.height = "";
    layer.classList.remove("selecting");
  }

  function resetAll(): void {
    for (const layer of layers()) reset(layer);
  }

  function onSelectionChange(): void {
    const selection = document.getSelection();
    if (!selection || selection.rangeCount === 0) {
      resetAll();
      return;
    }
    const ranges = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i));
    for (const layer of layers()) {
      if (ranges.some((r) => r.intersectsNode(layer))) layer.classList.add("selecting");
      else reset(layer);
    }
    // Firefox keeps the selection on text by itself.
    isFirefox ??= CSS.supports("-moz-user-select", "none");
    if (isFirefox) return;

    const range = ranges[0]!;
    const modifyStart =
      prevRange !== null &&
      (range.compareBoundaryPoints(Range.END_TO_END, prevRange) === 0 ||
        range.compareBoundaryPoints(Range.START_TO_END, prevRange) === 0);
    let anchor: Node = modifyStart ? range.startContainer : range.endContainer;
    if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode!;
    if (!modifyStart && range.endOffset === 0) {
      do {
        while (!anchor.previousSibling) anchor = anchor.parentNode!;
        anchor = anchor.previousSibling;
      } while (!anchor.childNodes.length);
    }
    const layer = anchor.parentElement?.closest(".af-pdf-text-layer") as HTMLElement | null;
    const end = layer && ends.get(layer);
    if (end) {
      end.style.width = layer.style.width;
      end.style.height = layer.style.height;
      end.style.userSelect = "text";
      anchor.parentElement!.insertBefore(end, modifyStart ? anchor : anchor.nextSibling);
    }
    prevRange = range.cloneRange();
  }

  function listen(): void {
    if (listening) return;
    listening = new AbortController();
    const opts = { signal: listening.signal };
    document.addEventListener("pointerdown", () => (pointerDown = true), opts);
    document.addEventListener("pointerup", () => {
      pointerDown = false;
      resetAll();
    }, opts);
    window.addEventListener("blur", () => {
      pointerDown = false;
      resetAll();
    }, opts);
    document.addEventListener("keyup", () => {
      if (!pointerDown) resetAll();
    }, opts);
    document.addEventListener("selectionchange", onSelectionChange, opts);
  }

  return {
    /** Call once `layer`'s text has been rendered. */
    attach(layer: HTMLElement): void {
      const end = document.createElement("div");
      end.className = "endOfContent";
      layer.append(end);
      ends.set(layer, end);
      layer.addEventListener("mousedown", () => layer.classList.add("selecting"));
      listen();
    },
    destroy(): void {
      listening?.abort();
      listening = null;
    },
  };
}
