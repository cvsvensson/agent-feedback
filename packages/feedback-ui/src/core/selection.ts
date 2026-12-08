import type { AnchorSelector, LineSpan } from "@agent-feedback/protocol";

/** Normalizes any two 1-based line numbers into a valid `LineSpan`. */
export function normalizeLineRange(a: number, b: number): LineSpan {
  const safeA = Math.max(1, Math.trunc(a));
  const safeB = Math.max(1, Math.trunc(b));
  return {
    start_line: Math.min(safeA, safeB),
    end_line: Math.max(safeA, safeB),
  };
}

/**
 * Click / Shift+click line selection helper.
 * Preserves `anchorLine` on Shift+click and resets it on normal click.
 */
export function extendLineSelection(
  anchorLine: number | null,
  targetLine: number,
  shiftKey: boolean
): { anchorLine: number; span: LineSpan } {
  const safeTarget = Math.max(1, Math.trunc(targetLine));
  if (shiftKey && anchorLine !== null && anchorLine >= 1) {
    return {
      anchorLine,
      span: normalizeLineRange(anchorLine, safeTarget),
    };
  }
  return {
    anchorLine: safeTarget,
    span: { start_line: safeTarget, end_line: safeTarget },
  };
}

/** Normalizes drag start and current line into a `LineSpan`. */
export function lineRangeFromDrag(
  startLine: number,
  currentLine: number
): LineSpan {
  return normalizeLineRange(startLine, currentLine);
}

export function formatLineSpan(span: LineSpan): string {
  if (span.start_line === span.end_line) {
    return `L${span.start_line}`;
  }
  return `L${span.start_line}\u2013L${span.end_line}`;
}

export function lineInSpan(line: number, span: LineSpan): boolean {
  return line >= span.start_line && line <= span.end_line;
}

export function lineSpanOverlaps(a: LineSpan, b: LineSpan): boolean {
  return a.start_line <= b.end_line && b.start_line <= a.end_line;
}

/** Extracts the primary line span for a selector when line-anchored. */
export function extractSelectorLineSpan(
  selector: AnchorSelector
): LineSpan | null {
  switch (selector.kind) {
    case "text_range":
      return selector.lines;
    case "markdown_block":
      return selector.source_lines ?? null;
    case "diff_range":
      return selector.new_lines ?? selector.old_lines ?? null;
    default:
      return null;
  }
}
