import test from "node:test";
import assert from "node:assert/strict";
import {
  extendLineSelection,
  extractSelectorLineSpan,
  formatLineSpan,
  lineInSpan,
  lineRangeFromDrag,
  lineSpanOverlaps,
  normalizeLineRange,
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
