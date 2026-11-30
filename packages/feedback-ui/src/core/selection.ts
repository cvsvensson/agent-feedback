import type {
  AnchorSelector,
  LineSpan,
  TextQuote,
} from "@agent-feedback/protocol";

export const DEFAULT_QUOTE_CONTEXT_CHARS = 150;

export interface LineRange {
  /** 1-based line number. */
  line: number;
  /** 0-based UTF-16 code-unit start offset in source string. */
  startOffset: number;
  /** 0-based UTF-16 code-unit end offset in source string (excluding `\r?\n`). */
  endOffset: number;
}

/**
 * Computes line offsets matching `feedback-domain::primitives::line_byte_ranges`.
 * A trailing newline does not introduce a phantom empty line, and `\r\n` is stripped from line text.
 */
export function computeLineRanges(source: string): LineRange[] {
  const ranges: LineRange[] = [];
  let pos = 0;
  let line = 1;

  while (pos < source.length) {
    const nl = source.indexOf("\n", pos);
    if (nl >= 0) {
      const endOffset =
        nl > pos && source.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      ranges.push({ line, startOffset: pos, endOffset });
      pos = nl + 1;
      line += 1;
    } else {
      ranges.push({ line, startOffset: pos, endOffset: source.length });
      pos = source.length;
    }
  }

  return ranges;
}

/** Splits source into 1-based indexed line contents matching `computeLineRanges`. */
export function splitSourceLines(source: string): string[] {
  return computeLineRanges(source).map((r) =>
    source.slice(r.startOffset, r.endOffset)
  );
}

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

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Returns true if `col` is a valid 0-based UTF-16 code-unit boundary in `line`. */
export function isValidUtf16Boundary(line: string, col: number): boolean {
  if (!Number.isInteger(col) || col < 0 || col > line.length) {
    return false;
  }
  if (col === 0 || col === line.length) {
    return true;
  }
  const prev = line.charCodeAt(col - 1);
  const curr = line.charCodeAt(col);
  return !(isHighSurrogate(prev) && isLowSurrogate(curr));
}

/** Validates a 0-based UTF-16 column on `line`, throwing on out-of-bounds or split surrogate pairs. */
export function assertValidUtf16Col(line: string, col: number): number {
  if (!Number.isInteger(col) || col < 0 || col > line.length) {
    throw new RangeError(
      `UTF-16 column ${col} is out of bounds for line length ${line.length}`
    );
  }
  if (!isValidUtf16Boundary(line, col)) {
    throw new RangeError(
      `UTF-16 column ${col} splits a surrogate pair`
    );
  }
  return col;
}

/** Converts a 0-based Unicode code-point index in `line` to a 0-based UTF-16 code-unit column. */
export function codePointOffsetToUtf16Col(
  line: string,
  codePointOffset: number
): number {
  if (!Number.isInteger(codePointOffset) || codePointOffset < 0) {
    throw new RangeError(`Invalid code-point offset: ${codePointOffset}`);
  }
  let utf16 = 0;
  let cpIndex = 0;
  for (const ch of line) {
    if (cpIndex === codePointOffset) {
      return utf16;
    }
    utf16 += ch.length;
    cpIndex += 1;
  }
  if (cpIndex === codePointOffset) {
    return utf16;
  }
  throw new RangeError(
    `Code-point offset ${codePointOffset} exceeds line length ${cpIndex}`
  );
}

/** Converts a 0-based UTF-16 code-unit column in `line` to a Unicode code-point index. */
export function utf16ColToCodePointOffset(
  line: string,
  utf16Col: number
): number {
  assertValidUtf16Col(line, utf16Col);
  let utf16 = 0;
  let cpIndex = 0;
  for (const ch of line) {
    if (utf16 === utf16Col) {
      return cpIndex;
    }
    utf16 += ch.length;
    cpIndex += 1;
  }
  return cpIndex;
}

/** Converts a UTF-8 byte offset within `line` to a 0-based UTF-16 code-unit column. */
export function utf8ByteOffsetToUtf16Col(
  line: string,
  byteOffset: number
): number {
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`Invalid UTF-8 byte offset: ${byteOffset}`);
  }
  let bytes = 0;
  let utf16 = 0;
  for (const ch of line) {
    if (bytes === byteOffset) {
      return utf16;
    }
    const cp = ch.codePointAt(0)!;
    const step = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + step > byteOffset) {
      throw new RangeError(
        `UTF-8 byte offset ${byteOffset} is not a character boundary`
      );
    }
    bytes += step;
    utf16 += ch.length;
  }
  if (bytes === byteOffset) {
    return utf16;
  }
  throw new RangeError(
    `UTF-8 byte offset ${byteOffset} exceeds line byte length ${bytes}`
  );
}

/** Converts a 0-based UTF-16 code-unit column in `line` to a UTF-8 byte offset. */
export function utf16ColToUtf8ByteOffset(
  line: string,
  utf16Col: number
): number {
  assertValidUtf16Col(line, utf16Col);
  let bytes = 0;
  let utf16 = 0;
  for (const ch of line) {
    if (utf16 === utf16Col) {
      return bytes;
    }
    const cp = ch.codePointAt(0)!;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    utf16 += ch.length;
  }
  return bytes;
}

/** Slices `contextChars` Unicode scalar values backward from `endOffset` without splitting surrogate pairs. */
function slicePrecedingCodePoints(
  source: string,
  endOffset: number,
  maxCodePoints: number
): string {
  if (maxCodePoints <= 0 || endOffset <= 0) {
    return "";
  }
  let pos = endOffset;
  let count = 0;
  while (pos > 0 && count < maxCodePoints) {
    pos -= 1;
    if (
      pos > 0 &&
      isLowSurrogate(source.charCodeAt(pos)) &&
      isHighSurrogate(source.charCodeAt(pos - 1))
    ) {
      pos -= 1;
    }
    count += 1;
  }
  return source.slice(pos, endOffset);
}

/** Slices `contextChars` Unicode scalar values forward from `startOffset` without splitting surrogate pairs. */
function sliceFollowingCodePoints(
  source: string,
  startOffset: number,
  maxCodePoints: number
): string {
  if (maxCodePoints <= 0 || startOffset >= source.length) {
    return "";
  }
  let pos = startOffset;
  let count = 0;
  while (pos < source.length && count < maxCodePoints) {
    const code = source.charCodeAt(pos);
    if (
      isHighSurrogate(code) &&
      pos + 1 < source.length &&
      isLowSurrogate(source.charCodeAt(pos + 1))
    ) {
      pos += 2;
    } else {
      pos += 1;
    }
    count += 1;
  }
  return source.slice(startOffset, pos);
}

/**
 * Extracts `TextQuote { exact, prefix, suffix }` for a 1-based `LineSpan`
 * with optional 0-based UTF-16 code-unit `start_col` / `end_col`.
 */
export function extractTextQuote(
  content: string,
  lines: LineSpan,
  contextChars = DEFAULT_QUOTE_CONTEXT_CHARS
): TextQuote {
  if (!Number.isInteger(lines.start_line) || lines.start_line < 1) {
    throw new RangeError(`start_line must be >= 1, got ${lines.start_line}`);
  }
  if (!Number.isInteger(lines.end_line) || lines.end_line < lines.start_line) {
    throw new RangeError(
      `end_line (${lines.end_line}) must be >= start_line (${lines.start_line})`
    );
  }

  const ranges = computeLineRanges(content);
  if (lines.end_line > ranges.length) {
    throw new RangeError(
      `line span ${lines.start_line}..${lines.end_line} exceeds document line count (${ranges.length})`
    );
  }

  const startRange = ranges[lines.start_line - 1]!;
  const startLineStr = content.slice(
    startRange.startOffset,
    startRange.endOffset
  );
  const startOffset =
    lines.start_col !== undefined && lines.start_col !== null
      ? startRange.startOffset +
        assertValidUtf16Col(startLineStr, lines.start_col)
      : startRange.startOffset;

  const endRange = ranges[lines.end_line - 1]!;
  const endLineStr = content.slice(endRange.startOffset, endRange.endOffset);
  const endOffset =
    lines.end_col !== undefined && lines.end_col !== null
      ? endRange.startOffset + assertValidUtf16Col(endLineStr, lines.end_col)
      : endRange.endOffset;

  if (endOffset < startOffset) {
    throw new RangeError(
      `end_col (${lines.end_col}) precedes start_col (${lines.start_col})`
    );
  }

  return {
    exact: content.slice(startOffset, endOffset),
    prefix: slicePrecedingCodePoints(content, startOffset, contextChars),
    suffix: sliceFollowingCodePoints(content, endOffset, contextChars),
  };
}
