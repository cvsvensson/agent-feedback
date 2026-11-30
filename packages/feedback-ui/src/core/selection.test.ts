import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  assertValidUtf16Col,
  codePointOffsetToUtf16Col,
  computeLineRanges,
  extendLineSelection,
  extractSelectorLineSpan,
  extractTextQuote,
  formatLineSpan,
  isValidUtf16Boundary,
  lineInSpan,
  lineRangeFromDrag,
  lineSpanOverlaps,
  normalizeLineRange,
  utf16ColToCodePointOffset,
  utf16ColToUtf8ByteOffset,
  utf8ByteOffsetToUtf16Col,
} from "./selection.js";

test("line range normalization, click/shift-click extension, and drag math", () => {
  assert.deepEqual(normalizeLineRange(12, 4), { start_line: 4, end_line: 12 });
  assert.deepEqual(normalizeLineRange(0, -3), { start_line: 1, end_line: 1 });

  const click = extendLineSelection(null, 10, false);
  assert.equal(click.anchorLine, 10);
  assert.deepEqual(click.span, { start_line: 10, end_line: 10 });

  const shiftDown = extendLineSelection(click.anchorLine, 15, true);
  assert.equal(shiftDown.anchorLine, 10);
  assert.deepEqual(shiftDown.span, { start_line: 10, end_line: 15 });

  const shiftUp = extendLineSelection(shiftDown.anchorLine, 6, true);
  assert.equal(shiftUp.anchorLine, 10);
  assert.deepEqual(shiftUp.span, { start_line: 6, end_line: 10 });

  assert.deepEqual(lineRangeFromDrag(22, 18), { start_line: 18, end_line: 22 });
  assert.equal(formatLineSpan({ start_line: 5, end_line: 5 }), "L5");
  assert.equal(formatLineSpan({ start_line: 5, end_line: 9 }), "L5\u2013L9");
  assert.equal(lineInSpan(7, { start_line: 5, end_line: 9 }), true);
  assert.equal(lineInSpan(10, { start_line: 5, end_line: 9 }), false);
  assert.equal(
    lineSpanOverlaps(
      { start_line: 5, end_line: 8 },
      { start_line: 8, end_line: 12 }
    ),
    true
  );
  assert.equal(
    lineSpanOverlaps(
      { start_line: 5, end_line: 7 },
      { start_line: 8, end_line: 12 }
    ),
    false
  );
  assert.deepEqual(
    extractSelectorLineSpan({
      kind: "markdown_block",
      heading_path: [],
      block_kind: "paragraph",
      block_ordinal: 0,
      quote: { exact: "hi", prefix: "", suffix: "" },
      source_lines: { start_line: 2, end_line: 3 },
    }),
    { start_line: 2, end_line: 3 }
  );
});

test("computeLineRanges handles LF, CRLF, and trailing newline identically to Rust", () => {
  assert.deepEqual(computeLineRanges(""), []);
  assert.equal(computeLineRanges("a\nb\n").length, 2);
  assert.equal(computeLineRanges("a\r\nb\r\n").length, 2);
  const crlf = "alpha\r\nbeta\r\n";
  const ranges = computeLineRanges(crlf);
  assert.equal(
    crlf.slice(ranges[0]!.startOffset, ranges[0]!.endOffset),
    "alpha"
  );
  assert.equal(
    crlf.slice(ranges[1]!.startOffset, ranges[1]!.endOffset),
    "beta"
  );
});

test("UTF-16 column conversions handle emojis and reject split surrogate pairs on sample.rs", () => {
  const sampleRs = fs.readFileSync(
    path.resolve("../../fixtures/artifacts/sample.rs"),
    "utf8"
  );
  const ranges = computeLineRanges(sampleRs);
  const line38Range = ranges[37]!;
  const line38 = sampleRs.slice(line38Range.startOffset, line38Range.endOffset);
  assert.ok(line38.includes("Status 🚀 summary"));

  // `    let label = "Status 🚀 summary";`
  const rocketIdx = line38.indexOf("🚀");
  assert.ok(rocketIdx > 0);

  // 🚀 is 2 UTF-16 code units and 4 UTF-8 bytes
  assert.equal(isValidUtf16Boundary(line38, rocketIdx), true);
  assert.equal(isValidUtf16Boundary(line38, rocketIdx + 1), false);
  assert.equal(isValidUtf16Boundary(line38, rocketIdx + 2), true);
  assert.throws(() => assertValidUtf16Col(line38, rocketIdx + 1));

  // Code point at `rocketIdx` is `rocketIdx` (all preceding chars are ASCII)
  assert.equal(utf16ColToCodePointOffset(line38, rocketIdx), rocketIdx);
  assert.equal(utf16ColToCodePointOffset(line38, rocketIdx + 2), rocketIdx + 1);
  assert.equal(codePointOffsetToUtf16Col(line38, rocketIdx + 1), rocketIdx + 2);

  // UTF-8 byte offset after rocket is +4 bytes vs +2 UTF-16 code units
  assert.equal(utf16ColToUtf8ByteOffset(line38, rocketIdx + 2), rocketIdx + 4);
  assert.equal(utf8ByteOffsetToUtf16Col(line38, rocketIdx + 4), rocketIdx + 2);

  // Extract quote covering `"Status 🚀"` using 0-based UTF-16 columns
  const startCol = line38.indexOf("Status");
  const endCol = rocketIdx + 2;
  const quote = extractTextQuote(sampleRs, {
    start_line: 38,
    end_line: 38,
    start_col: startCol,
    end_col: endCol,
  });
  assert.equal(quote.exact, "Status 🚀");
  assert.ok([...quote.prefix].length > 0 && [...quote.prefix].length <= 150);
  assert.ok(quote.suffix.startsWith(" summary"));
  assert.ok([...quote.suffix].length <= 150);
});

test("extractTextQuote extracts multi-line quotes with 150-code-point context", () => {
  const sampleRs = fs.readFileSync(
    path.resolve("../../fixtures/artifacts/sample.rs"),
    "utf8"
  );
  const quote = extractTextQuote(
    sampleRs,
    { start_line: 16, end_line: 23 },
    150
  );
  assert.ok(quote.exact.startsWith("    pub fn clamped"));
  assert.ok(quote.exact.endsWith("    }"));
  assert.ok([...quote.prefix].length <= 150);
  assert.ok([...quote.suffix].length <= 150);
});
