import type { ViewerProps } from "@agent-feedback/protocol";
import { clearChildren, el } from "../ui/dom.js";

export interface ZoomStripOptions {
  /** Shown before the zoom buttons, e.g. a page readout. */
  leading?: HTMLElement;
  /** Sits between Zoom out and Zoom in and shows the zoom level. */
  readout: HTMLElement;
  fitTitle: string;
  zoomBy(step: -1 | 1): void;
  fit(): void;
}

/**
 * The zoom controls of the PDF and image viewers, in the app's header when it offers one
 * and otherwise in a strip at the top of `root`.
 */
export function createZoomStrip(root: HTMLElement, props: ViewerProps, opts: ZoomStripOptions) {
  const externalHost = props.callbacks.headerControlsHost ?? null;
  const strip = externalHost ?? el("div", { className: "af-top-strip af-viewer-top-strip" });
  if (!externalHost) root.appendChild(strip);

  const zoomButton = (title: string, label: string, step: -1 | 1) =>
    el(
      "button",
      { type: "button", className: "af-strip-btn", title, "aria-label": title, onClick: () => opts.zoomBy(step) },
      label
    );
  const fitBtn = el(
    "button",
    { type: "button", className: "af-strip-btn is-active", title: opts.fitTitle, onClick: () => opts.fit() },
    "Fit"
  );
  const group = el(
    "div",
    { className: "af-strip-group" },
    opts.leading,
    zoomButton("Zoom out", "-", -1),
    opts.readout,
    zoomButton("Zoom in", "+", 1),
    fitBtn
  );

  return {
    /** Puts the controls back into the header, which the app clears between documents. */
    render(): void {
      clearChildren(strip);
      strip.appendChild(group);
    },
    setFitActive(active: boolean): void {
      fitBtn.classList.toggle("is-active", active);
    },
    destroy(): void {
      if (externalHost) clearChildren(externalHost);
    },
  };
}
