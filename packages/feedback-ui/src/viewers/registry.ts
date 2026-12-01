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

const diffLazyDescriptor: ViewerDescriptor = {
  id: "diff",
  priority: 10,
  supports(target) {
    return target.kind === "git_diff_entry";
  },
  async load() {
    const mod = await import("./diff/index.js");
    return mod.diffViewerFactory;
  },
};

const codeLazyDescriptor: ViewerDescriptor = {
  id: "code",
  priority: 20,
  supports(target) {
    if (target.kind === "git_diff_entry") return false;
    return (
      target.media_type === "text" ||
      target.media_type === "markdown" ||
      target.media_type === "svg"
    );
  },
  async load() {
    const mod = await import("./code/index.js");
    return mod.codeViewerFactory;
  },
};

/**
 * Registers all 5 lazy-loaded polymorphic viewer descriptors (`PdfViewer`, `ImageSvgViewer`,
 * `MarkdownViewer`, `DiffViewer`, and `CodeViewer`). All viewer modules are dynamically
 * `import()`ed on demand so initial load stays minimal.
 */
export function createDefaultViewerRegistry(): ViewerRegistry {
  const registry = new ViewerRegistry();
  registry.register(pdfLazyDescriptor);
  registry.register(imageLazyDescriptor);
  registry.register(markdownLazyDescriptor);
  registry.register(diffLazyDescriptor);
  registry.register(codeLazyDescriptor);
  return registry;
}
