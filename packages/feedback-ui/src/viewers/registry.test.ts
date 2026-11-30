import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultViewerRegistry } from "./registry.js";

test("ViewerRegistry routes all 5 target/media kinds in priority order and lazy-loads factories", async () => {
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

  const svgAll = registry.resolveAll({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.svg",
    media_type: "svg",
  });
  assert.deepEqual(
    svgAll.map((d) => d.id),
    ["image", "code"]
  );

  // 3. Markdown -> MarkdownViewer (priority 10), fallback CodeViewer (priority 20)
  const mdAll = registry.resolveAll({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.md",
    media_type: "markdown",
  });
  assert.deepEqual(
    mdAll.map((d) => d.id),
    ["markdown", "code"]
  );

  // 4. Git Diff -> DiffViewer (priority 10), even if media_type is markdown or pdf
  const diffDescriptor = registry.resolve({
    kind: "git_diff_entry",
    new_path: "fixtures/artifacts/sample.md",
    change_kind: "modified",
    basis: { kind: "working_tree_vs_index" },
    media_type: "markdown",
  });
  assert.ok(diffDescriptor);
  assert.equal(diffDescriptor.id, "diff");
  assert.equal(diffDescriptor.priority, 10);

  // 5. Text/Code -> CodeViewer (priority 20)
  const rsDescriptor = registry.resolve({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.rs",
    media_type: "text",
  });
  assert.ok(rsDescriptor);
  assert.equal(rsDescriptor.id, "code");
  assert.equal(rsDescriptor.priority, 20);

  // All 5 lazy factories load cleanly
  for (const desc of [
    pdfDescriptor,
    pngDescriptor,
    mdAll[0]!,
    diffDescriptor,
    rsDescriptor,
  ]) {
    const factory = await desc.load();
    assert.equal(typeof factory.mount, "function");
  }
});
