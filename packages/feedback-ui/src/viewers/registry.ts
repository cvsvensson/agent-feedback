import { ViewerRegistry, type ViewerDescriptor } from "@agent-feedback/protocol";

export const markdownLazyDescriptor: ViewerDescriptor = {
  id: "markdown",
  displayName: "Markdown Viewer",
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

export const codeLazyDescriptor: ViewerDescriptor = {
  id: "code",
  displayName: "Code & Text Viewer",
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
 * Registers the default polymorphic viewer descriptors (`MarkdownViewer` priority 10, `CodeViewer` priority 20).
 * Both viewer modules are dynamically `import()`ed on demand so initial Studio JS stays minimal.
 */
export function createDefaultViewerRegistry(): ViewerRegistry {
  const registry = new ViewerRegistry();
  registry.register(markdownLazyDescriptor);
  registry.register(codeLazyDescriptor);
  return registry;
}
