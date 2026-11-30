import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultViewerRegistry } from "./registry.js";

test("ViewerRegistry resolves sample.md to MarkdownViewer and sample.rs to CodeViewer", async () => {
  const registry = createDefaultViewerRegistry();

  const mdDescriptor = registry.resolve({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.md",
    media_type: "markdown",
  });
  assert.ok(mdDescriptor);
  assert.equal(mdDescriptor.id, "markdown");
  assert.equal(mdDescriptor.priority, 10);

  const rsDescriptor = registry.resolve({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.rs",
    media_type: "text",
  });
  assert.ok(rsDescriptor);
  assert.equal(rsDescriptor.id, "code");
  assert.equal(rsDescriptor.priority, 20);

  // Markdown matches both MarkdownViewer (10) and CodeViewer (20) in priority order
  const mdAll = registry.resolveAll({
    kind: "workspace_file",
    path: "fixtures/artifacts/sample.md",
    media_type: "markdown",
  });
  assert.deepEqual(
    mdAll.map((d) => d.id),
    ["markdown", "code"]
  );

  // Unsupported Milestone 1 types resolve cleanly to undefined
  assert.equal(
    registry.resolve({
      kind: "workspace_file",
      path: "fixtures/artifacts/sample.pdf",
      media_type: "pdf",
    }),
    undefined
  );

  // Lazy factory loading succeeds
  const mdFactory = await mdDescriptor.load();
  assert.equal(typeof mdFactory.mount, "function");
  const codeFactory = await rsDescriptor.load();
  assert.equal(typeof codeFactory.mount, "function");
});
