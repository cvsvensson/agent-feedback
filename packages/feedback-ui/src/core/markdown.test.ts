import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  escapeHtml,
  inlineTokensToPlainText,
  isSafeMarkdownUrl,
  parseInlineTokens,
  parseMarkdownBlocks,
  renderInlineTokensHtml,
} from "./markdown.js";

test("parseMarkdownBlocks maps sample.md blocks to exact 1-based data-source-line ranges and heading paths", () => {
  const sampleMd = fs.readFileSync(
    path.resolve("../../fixtures/artifacts/sample.md"),
    "utf8"
  );
  const doc = parseMarkdownBlocks(sampleMd);

  assert.equal(doc.lineCount, 36);
  assert.equal(doc.blocks.length, 14);

  // L1: # Architecture
  assert.equal(doc.blocks[0]!.blockKind, "heading");
  assert.equal(doc.blocks[0]!.startLine, 1);
  assert.equal(doc.blocks[0]!.endLine, 1);
  assert.deepEqual(doc.blocks[0]!.headingPath, ["Architecture"]);

  // L9-L13: GFM Table
  const table = doc.blocks[4]!;
  assert.equal(table.blockKind, "table");
  assert.equal(table.startLine, 9);
  assert.equal(table.endLine, 13);
  assert.deepEqual(table.headingPath, ["Architecture", "Overview"]);
  if (table.blockKind === "table") {
    assert.equal(table.headers.length, 3);
    assert.equal(table.rows.length, 3);
    assert.deepEqual(table.alignments, ["left", "left", "left"]);
  }

  // L17: Inline math paragraph
  const mathPara = doc.blocks[6]!;
  assert.equal(mathPara.blockKind, "paragraph");
  assert.equal(mathPara.startLine, 17);
  assert.deepEqual(mathPara.headingPath, ["Architecture", "Overview", "Details"]);
  if (mathPara.blockKind === "paragraph") {
    assert.ok(mathPara.inline.some((t) => t.kind === "math" && t.tex === "E = mc^2"));
  }

  // L19-L21: Display math block
  const mathBlock = doc.blocks[7]!;
  assert.equal(mathBlock.blockKind, "math_block");
  assert.equal(mathBlock.startLine, 19);
  assert.equal(mathBlock.endLine, 21);

  // L25-L30: Fenced rust code block
  const codeBlock = doc.blocks[9]!;
  assert.equal(codeBlock.blockKind, "code_block");
  assert.equal(codeBlock.startLine, 25);
  assert.equal(codeBlock.endLine, 30);
  if (codeBlock.blockKind === "code_block") {
    assert.equal(codeBlock.lang, "rust");
    assert.ok(codeBlock.code.includes("pub struct ArtifactAnchor"));
  }

  // L32: #### Checklist, followed by L34-L36 list_items
  assert.equal(doc.blocks[10]!.blockKind, "heading");
  assert.deepEqual(doc.blocks[10]!.headingPath, [
    "Architecture",
    "Overview",
    "Details",
    "Checklist",
  ]);
  assert.equal(doc.blocks[11]!.blockKind, "list_item");
  assert.equal(doc.blocks[11]!.startLine, 34);
  assert.equal(doc.blocks[12]!.startLine, 35);
  assert.equal(doc.blocks[13]!.startLine, 36);
  // Intraword underscore inside inline code stays intact
  assert.ok(doc.blocks[12]!.plainText.includes("list_feedback"));
});

test("markdown parser escapes raw HTML XSS payloads and blocks dangerous URLs", () => {
  assert.equal(isSafeMarkdownUrl("https://example.com/docs"), true);
  assert.equal(isSafeMarkdownUrl("mailto:review@example.com"), true);
  assert.equal(isSafeMarkdownUrl("./fixtures/sample.rs"), true);
  assert.equal(isSafeMarkdownUrl("#section-1"), true);

  assert.equal(isSafeMarkdownUrl("javascript:alert(1)"), false);
  assert.equal(isSafeMarkdownUrl("JaVaScRiPt:alert(1)"), false);
  assert.equal(isSafeMarkdownUrl("  java\tscript:alert(1)"), false);
  assert.equal(isSafeMarkdownUrl("data:text/html,<script>alert(1)</script>"), false);
  assert.equal(isSafeMarkdownUrl("vbscript:msgbox(1)"), false);

  const xssDoc = parseMarkdownBlocks(
    `<script>alert(1)</script> <img src=x onerror=alert(1)> [click](javascript:alert(1)) [ok](https://example.com) ![bad](data:text/html,xss)`
  );
  const block = xssDoc.blocks[0]!;
  assert.equal(block.blockKind, "paragraph");
  if (block.blockKind === "paragraph") {
    // Dangerous links must NOT produce link/image tokens
    assert.equal(
      block.inline.filter((t) => t.kind === "link").length,
      1
    );
    assert.equal(
      block.inline.filter((t) => t.kind === "image").length,
      0
    );

    const rendered = renderInlineTokensHtml(block.inline);
    assert.equal(rendered.includes("<script>"), false);
    assert.equal(rendered.includes("<img"), false);
    assert.equal(rendered.includes("javascript:"), false);
    assert.ok(rendered.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(rendered.includes("&lt;img src=x onerror=alert(1)&gt;"));
    assert.ok(rendered.includes('<a href="https://example.com"'));
  }

  assert.equal(
    escapeHtml(`"'><&`),
    "&quot;&#39;&gt;&lt;&amp;"
  );
  assert.equal(
    inlineTokensToPlainText(parseInlineTokens("**bold** and _snake_case_")),
    "bold and snake_case"
  );
});

test("only leading YAML front matter is skipped, as in the Rust block walk", () => {
  const doc = parseMarkdownBlocks("---\ntitle: T\n---\n\n# A\n\n---\nb\n\nc\n\n---\n");
  assert.deepEqual(
    doc.blocks.map((b) => [b.blockKind, b.blockOrdinal, b.startLine]),
    [
      ["heading", 0, 5],
      ["thematic_break", 1, 7],
      ["paragraph", 2, 8],
      ["paragraph", 3, 10],
      ["thematic_break", 4, 12],
    ]
  );
});
