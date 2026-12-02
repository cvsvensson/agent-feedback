import { ViewerRegistry, type ViewerDescriptor } from "@agent-feedback/protocol";

const pdfLazyDescriptor: ViewerDescriptor = {
  id: "pdf",
  priority: 10,
  supports(target) {
    return target.kind !== "git_diff_entry" && target.media_type === "pdf";
  },
  async load() {
    const mod = await import("./pdf/index.js");
    return mod.pdfViewerFactory;
  },
};

const imageLazyDescriptor: ViewerDescriptor = {
  id: "image",
  priority: 10,
  supports(target) {
    return (
      target.kind !== "git_diff_entry" &&
      (target.media_type === "raster_image" || target.media_type === "svg")
    );
  },
  async load() {
    const mod = await import("./image/index.js");
    return mod.imageViewerFactory;
  },
};

export const markdownLazyDescriptor: ViewerDescriptor = {
  id: "markdown",
  priority: 10,
  supports(target) {
    return (
      target.kind !== "git_diff_entry" && target.media_type === "markdown"
    );
  },
  async load() {
    const mod = await import("./markdown/index.js");
    return mod.markdownViewerFactory;
  },
};

/**
 * Registers the lazy-loaded PDF, image/SVG and Markdown viewers. Other files and Git diffs
 * have no viewer here; they are commented on in an editor.
 */
export function createDefaultViewerRegistry(): ViewerRegistry {
  const registry = new ViewerRegistry();
  registry.register(pdfLazyDescriptor);
  registry.register(imageLazyDescriptor);
  registry.register(markdownLazyDescriptor);
  return registry;
}
