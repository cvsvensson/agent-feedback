import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultViewerRegistry } from "./registry.js";

test("ViewerRegistry routes PDFs, images and Markdown to their viewers and has none for source files or diffs", async () => {
  const registry = createDefaultViewerRegistry();

  // 1. PDF -> PdfViewer (priority 10)
  const pdfDescriptor = registry.resolve({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.pdf",
    media_type: "pdf",
  });
  assert.ok(pdfDescriptor);
  assert.equal(pdfDescriptor.id, "pdf");
  assert.equal(pdfDescriptor.priority, 10);

  // External PDF -> PdfViewer
  const extPdfDescriptor = registry.resolve({
    kind: "external_artifact",
    display_name: "paper.pdf",
    media_type: "pdf",
    sha256: "a".repeat(64),
  });
  assert.equal(extPdfDescriptor?.id, "pdf");

  // 2. Raster image & SVG -> ImageSvgViewer (priority 10)
  const pngDescriptor = registry.resolve({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.png",
    media_type: "raster_image",
  });
  assert.ok(pngDescriptor);
  assert.equal(pngDescriptor.id, "image");
  assert.equal(pngDescriptor.priority, 10);

  const svgDescriptor = registry.resolve({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.svg",
    media_type: "svg",
  });
  assert.equal(svgDescriptor?.id, "image");

  // 3. Markdown -> MarkdownViewer
  const mdDescriptor = registry.resolve({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.md",
    media_type: "markdown",
  });
  assert.ok(mdDescriptor);
  assert.equal(mdDescriptor.id, "markdown");

  // Source files and Git diffs have no viewer
  assert.equal(
    registry.resolve({
      kind: "git_diff_entry",
      new_path: "fixtures/artifacts/sample.md",
      change_kind: "modified",
      basis: { kind: "working_tree_vs_index" },
      media_type: "markdown",
    }),
    undefined
  );
  assert.equal(
    registry.resolve({
      kind: "workspace_file",
      path: "fixtures/artifacts/sample.rs",
      media_type: "text",
    }),
    undefined
  );

  // The lazy factories load cleanly
  for (const desc of [
    pdfDescriptor,
    pngDescriptor,
    mdDescriptor,
  ]) {
    const factory = await desc.load();
    assert.equal(typeof factory.mount, "function");
  }
});
