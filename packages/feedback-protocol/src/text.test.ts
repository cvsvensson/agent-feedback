import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computeLineRanges, extractTextQuote, inferMediaTypeFromPath } from "./text.ts";

const sampleRs = fs.readFileSync(
  path.resolve("../../fixtures/artifacts/sample.rs"),
  "utf8"
);

test("computeLineRanges handles LF, CRLF, and trailing newline identically to Rust", () => {
  assert.deepEqual(computeLineRanges(""), []);
  assert.equal(computeLineRanges("a\nb\n").length, 2);
  const crlf = "alpha\r\nbeta\r\n";
  const ranges = computeLineRanges(crlf);
  assert.equal(ranges.length, 2);
  assert.equal(crlf.slice(ranges[0]!.startOffset, ranges[0]!.endOffset), "alpha");
  assert.equal(crlf.slice(ranges[1]!.startOffset, ranges[1]!.endOffset), "beta");
});

test("extractTextQuote quotes UTF-16 columns with code-point context across CRLF", () => {
  const doc = "first line\r\nconst 🚀 = 42;\r\nlast line";
  const quote = extractTextQuote(doc, { start_line: 2, end_line: 2, start_col: 6, end_col: 8 }, 8);
  assert.deepEqual(quote, { exact: "🚀", prefix: "\r\nconst ", suffix: " = 42;\r\n" });

  const multi = extractTextQuote("alpha\nbeta\ngamma", { start_line: 1, end_line: 2 });
  assert.deepEqual(multi, { exact: "alpha\nbeta", prefix: "", suffix: "\ngamma" });

  const lines = extractTextQuote(sampleRs, { start_line: 16, end_line: 23 });
  assert.ok(lines.exact.startsWith("    pub fn clamped"));
  assert.ok([...lines.prefix].length <= 150 && [...lines.suffix].length <= 150);
});

test("extractTextQuote rejects spans outside the text and columns inside a surrogate pair", () => {
  assert.throws(() => extractTextQuote("a\nb\n", { start_line: 3, end_line: 3 }), RangeError);
  assert.throws(() => extractTextQuote("a", { start_line: 1, end_line: 1, end_col: 5 }), RangeError);
  assert.throws(
    () => extractTextQuote("x🚀", { start_line: 1, end_line: 1, start_col: 2 }),
    RangeError
  );
});

test("inferMediaTypeFromPath follows MediaType::from_extension", () => {
  assert.equal(inferMediaTypeFromPath("docs/README.md"), "markdown");
  assert.equal(inferMediaTypeFromPath("paper.qmd"), "markdown");
  assert.equal(inferMediaTypeFromPath("paper.PDF"), "pdf");
  assert.equal(inferMediaTypeFromPath("diagram.svg"), "svg");
  assert.equal(inferMediaTypeFromPath("photo.webp"), "raster_image");
  assert.equal(inferMediaTypeFromPath("notes.markdown"), "text");
  assert.equal(inferMediaTypeFromPath("scan.bmp"), "text");
  assert.equal(inferMediaTypeFromPath("dir.pdf/.pdf"), "text");
});
