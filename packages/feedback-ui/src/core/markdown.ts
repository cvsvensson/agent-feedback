import type { MarkdownBlockKind } from "@agent-feedback/protocol";

export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: InlineToken[] }
  | { kind: "em"; children: InlineToken[] }
  | { kind: "del"; children: InlineToken[] }
  | { kind: "math"; tex: string }
  | { kind: "link"; label: InlineToken[]; href: string }
  | { kind: "image"; alt: string; src: string };

export type TableAlignment = "left" | "center" | "right" | null;

export interface ParsedMarkdownBlockBase {
  blockKind: MarkdownBlockKind;
  blockOrdinal: number;
  startLine: number;
  endLine: number;
  headingPath: string[];
  rawText: string;
  plainText: string;
}

export type ParsedMarkdownBlock =
  | (ParsedMarkdownBlockBase & {
      blockKind: "heading";
      level: 1 | 2 | 3 | 4 | 5 | 6;
      inline: InlineToken[];
    })
  | (ParsedMarkdownBlockBase & {
      blockKind: "paragraph";
      inline: InlineToken[];
    })
  | (ParsedMarkdownBlockBase & {
      blockKind: "code_block";
      lang: string;
      code: string;
    })
  | (ParsedMarkdownBlockBase & {
      blockKind: "blockquote";
      inline: InlineToken[];
    })
  | (ParsedMarkdownBlockBase & {
      blockKind: "list_item";
      ordered: boolean;
      startNumber: number;
      checked: boolean | null;
      indent: number;
      inline: InlineToken[];
    })
  | (ParsedMarkdownBlockBase & {
      blockKind: "table";
      headers: InlineToken[][];
      alignments: TableAlignment[];
      rows: InlineToken[][][];
    })
  | (ParsedMarkdownBlockBase & {
      blockKind: "math_block";
      tex: string;
    })
  | (ParsedMarkdownBlockBase & {
      blockKind: "thematic_break";
    });

export interface ParsedMarkdownDoc {
  blocks: ParsedMarkdownBlock[];
  headings: Array<{
    level: number;
    text: string;
    startLine: number;
    blockOrdinal: number;
    headingPath: string[];
  }>;
  lineCount: number;
}

const ALLOWED_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/**
 * Escapes all HTML-significant characters so arbitrary strings are 100% inert text.
 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Strict URL sanitizer blocking `javascript:`, `vbscript:`, `data:`, and control-char obfuscation.
 * Allows `http:`, `https:`, `mailto:`, `#anchor`, and scheme-less relative paths.
 */
export function isSafeMarkdownUrl(rawUrl: string): boolean {
  // Strip ASCII whitespace & control characters browsers ignore when parsing URL schemes.
  const cleaned = rawUrl.replace(/[\u0000-\u0020\u007f]/g, "").trim();
  if (!cleaned) {
    return false;
  }
  if (cleaned.startsWith("#")) {
    return true;
  }
  // Reject protocol-relative `//evil.com` if unintended? Wait: relative paths start with `/`, `./`, `../`, or filename.
  // Check explicit URL scheme (`scheme:` before any `/`, `?`, or `#`).
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  if (schemeMatch) {
    const scheme = `${schemeMatch[1]!.toLowerCase()}:`;
    return ALLOWED_SCHEMES.has(scheme);
  }
  return true;
}

/** Extracts clean plain text from parsed inline tokens. */
export function inlineTokensToPlainText(tokens: readonly InlineToken[]): string {
  let out = "";
  for (const token of tokens) {
    switch (token.kind) {
      case "text":
      case "code":
        out += token.text;
        break;
      case "math":
        out += token.tex;
        break;
      case "strong":
      case "em":
      case "del":
        out += inlineTokensToPlainText(token.children);
        break;
      case "link":
        out += inlineTokensToPlainText(token.label);
        break;
      case "image":
        out += token.alt;
        break;
    }
  }
  return out;
}

/** Renders inline tokens to safely escaped HTML (useful for testing and safe HTML serialization). */
export function renderInlineTokensHtml(tokens: readonly InlineToken[]): string {
  let out = "";
  for (const token of tokens) {
    switch (token.kind) {
      case "text":
        out += escapeHtml(token.text);
        break;
      case "code":
        out += `<code>${escapeHtml(token.text)}</code>`;
        break;
      case "strong":
        out += `<strong>${renderInlineTokensHtml(token.children)}</strong>`;
        break;
      case "em":
        out += `<em>${renderInlineTokensHtml(token.children)}</em>`;
        break;
      case "del":
        out += `<del>${renderInlineTokensHtml(token.children)}</del>`;
        break;
      case "math":
        out += `<span class="af-md-math-inline">${escapeHtml(token.tex)}</span>`;
        break;
      case "link":
        if (isSafeMarkdownUrl(token.href)) {
          out += `<a href="${escapeHtml(token.href)}" rel="noopener noreferrer">${renderInlineTokensHtml(token.label)}</a>`;
        } else {
          out += renderInlineTokensHtml(token.label);
        }
        break;
      case "image":
        if (isSafeMarkdownUrl(token.src)) {
          out += `<img src="${escapeHtml(token.src)}" alt="${escapeHtml(token.alt)}" />`;
        } else {
          out += escapeHtml(token.alt);
        }
        break;
    }
  }
  return out;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function findClosingDelimiter(
  input: string,
  start: number,
  delim: string,
  intrawordAllowed: boolean
): number {
  let i = start;
  while (i <= input.length - delim.length) {
    if (input[i] === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (input[i] === "`") {
      // Skip over inline code spans so delimiters inside code don't prematurely close formatting.
      const tickRun = countLeadingChars(input, i, "`");
      const closeTick = findClosingBackticks(input, i + tickRun, tickRun);
      if (closeTick >= 0) {
        i = closeTick + tickRun;
        continue;
      }
    }
    if (input.startsWith(delim, i)) {
      const prev = i > 0 ? input[i - 1] : undefined;
      const next =
        i + delim.length < input.length ? input[i + delim.length] : undefined;
      if (prev && !/\s/.test(prev)) {
        if (intrawordAllowed || !isWordChar(next)) {
          return i;
        }
      }
    }
    i += 1;
  }
  return -1;
}

function countLeadingChars(input: string, idx: number, ch: string): number {
  let end = idx;
  while (end < input.length && input[end] === ch) {
    end += 1;
  }
  return end - idx;
}

function findClosingBackticks(
  input: string,
  start: number,
  tickCount: number
): number {
  let i = start;
  while (i < input.length) {
    if (input[i] === "`") {
      const run = countLeadingChars(input, i, "`");
      if (run === tickCount) {
        return i;
      }
      i += run;
    } else {
      i += 1;
    }
  }
  return -1;
}

function findClosingBracket(input: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findClosingParen(input: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findInlineMathClose(input: string, start: number): number {
  let i = start;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "\n") {
      return -1;
    }
    if (ch === "$") {
      if (input[i + 1] === "$") {
        i += 2;
        continue;
      }
      const prev = i > 0 ? input[i - 1] : undefined;
      const next = i + 1 < input.length ? input[i + 1] : undefined;
      if (prev && !/\s/.test(prev) && (!next || !/[0-9]/.test(next))) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

/**
 * Parses GFM inline tokens (`code`, `**strong**`, `*em*`, `~~del~~`, `$math$`, `[label](href)`, `![alt](src)`).
 * Raw HTML is kept verbatim as `text` tokens and never interpreted as HTML elements.
 */
export function parseInlineTokens(input: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let textBuf = "";
  let i = 0;

  const flushText = () => {
    if (textBuf.length > 0) {
      tokens.push({ kind: "text", text: textBuf });
      textBuf = "";
    }
  };

  while (i < input.length) {
    const ch = input[i]!;

    // Backslash escape for ASCII punctuation
    if (ch === "\\" && i + 1 < input.length && /[\\`*_~[\]()$!<>|]/.test(input[i + 1]!)) {
      textBuf += input[i + 1]!;
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === "`") {
      const tickCount = countLeadingChars(input, i, "`");
      const closeIdx = findClosingBackticks(input, i + tickCount, tickCount);
      if (closeIdx >= 0) {
        flushText();
        let code = input.slice(i + tickCount, closeIdx);
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim().length > 0
        ) {
          code = code.slice(1, -1);
        }
        tokens.push({ kind: "code", text: code });
        i = closeIdx + tickCount;
        continue;
      }
    }

    // Image ![alt](src)
    if (ch === "!" && input[i + 1] === "[") {
      const closeBracket = findClosingBracket(input, i + 1);
      if (closeBracket >= 0 && input[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(input, closeBracket + 1);
        if (closeParen >= 0) {
          flushText();
          const alt = input.slice(i + 2, closeBracket);
          const rawSrc = input.slice(closeBracket + 2, closeParen).trim();
          const src = rawSrc.replace(/^<(.*)>$/, "$1").split(/\s+/)[0] ?? "";
          if (isSafeMarkdownUrl(src)) {
            tokens.push({ kind: "image", alt, src });
          } else {
            tokens.push({ kind: "text", text: alt });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Link [label](href)
    if (ch === "[") {
      const closeBracket = findClosingBracket(input, i);
      if (closeBracket >= 0 && input[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(input, closeBracket + 1);
        if (closeParen >= 0) {
          flushText();
          const labelStr = input.slice(i + 1, closeBracket);
          const rawHref = input.slice(closeBracket + 2, closeParen).trim();
          const href = rawHref.replace(/^<(.*)>$/, "$1").split(/\s+/)[0] ?? "";
          const label = parseInlineTokens(labelStr);
          if (isSafeMarkdownUrl(href)) {
            tokens.push({ kind: "link", label, href });
          } else {
            // Neutralize dangerous URLs (`javascript:`, `data:`, etc.) into plain text.
            tokens.push(...label);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Inline math $...$
    if (ch === "$" && input[i + 1] !== "$") {
      const next = i + 1 < input.length ? input[i + 1] : undefined;
      if (next && !/\s/.test(next)) {
        const closeIdx = findInlineMathClose(input, i + 1);
        if (closeIdx > i + 1) {
          flushText();
          tokens.push({ kind: "math", tex: input.slice(i + 1, closeIdx) });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    // Strikethrough ~~...~~
    if (ch === "~" && input[i + 1] === "~") {
      const next = input[i + 2];
      if (next && !/\s/.test(next)) {
        const closeIdx = findClosingDelimiter(input, i + 2, "~~", true);
        if (closeIdx > i + 2) {
          flushText();
          tokens.push({
            kind: "del",
            children: parseInlineTokens(input.slice(i + 2, closeIdx)),
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Strong **...** or __...__
    if ((ch === "*" && input[i + 1] === "*") || (ch === "_" && input[i + 1] === "_")) {
      const delim = ch + ch;
      const prev = i > 0 ? input[i - 1] : undefined;
      const next = input[i + 2];
      const intraword = ch === "*";
      if (next && !/\s/.test(next) && (intraword || !isWordChar(prev))) {
        const closeIdx = findClosingDelimiter(input, i + 2, delim, intraword);
        if (closeIdx > i + 2) {
          flushText();
          tokens.push({
            kind: "strong",
            children: parseInlineTokens(input.slice(i + 2, closeIdx)),
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Emphasis *...* or _..._
    if (ch === "*" || ch === "_") {
      const prev = i > 0 ? input[i - 1] : undefined;
      const next = input[i + 1];
      const intraword = ch === "*";
      if (
        next &&
        next !== ch &&
        !/\s/.test(next) &&
        (intraword || !isWordChar(prev))
      ) {
        const closeIdx = findClosingDelimiter(input, i + 1, ch, intraword);
        if (closeIdx > i + 1) {
          flushText();
          tokens.push({
            kind: "em",
            children: parseInlineTokens(input.slice(i + 1, closeIdx)),
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    textBuf += ch;
    i += 1;
  }

  flushText();
  return tokens;
}

const ATX_HEADING_RE = /^\s{0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+\s*)?$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const THEMATIC_BREAK_RE = /^\s{0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UNORDERED_LIST_RE = /^(\s*)([-*+])\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;
const TABLE_DELIM_RE =
  /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(delimLine: string): TableAlignment[] {
  return splitTableRow(delimLine).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (left) return "left";
    if (right) return "right";
    return null;
  });
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const headerLine = lines[idx]!;
  const delimLine = lines[idx + 1]!;
  if (!headerLine.includes("|") || !delimLine.includes("-")) {
    return false;
  }
  if (!TABLE_DELIM_RE.test(delimLine)) {
    return false;
  }
  const headerCells = splitTableRow(headerLine);
  const delimCells = splitTableRow(delimLine);
  return headerCells.length > 0 && headerCells.length === delimCells.length;
}

function isBlockInterrupt(lines: string[], idx: number): boolean {
  const line = lines[idx]!;
  if (line.trim() === "") return true;
  if (ATX_HEADING_RE.test(line)) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (THEMATIC_BREAK_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (UNORDERED_LIST_RE.test(line)) return true;
  if (ORDERED_LIST_RE.test(line)) return true;
  if (line.trim().startsWith("$$")) return true;
  if (isTableStart(lines, idx)) return true;
  return false;
}

/** Lines taken by YAML front matter (`---` ... `---` or `...`) at the very start, else 0. */
function frontMatterLineCount(lines: string[]): number {
  if (lines[0] !== "---") return 0;
  const close = lines.findIndex((l, idx) => idx > 0 && (l === "---" || l === "..."));
  return close < 0 ? 0 : close + 1;
}

/**
 * Line-tracking GFM Markdown parser producing deterministic `MarkdownBlock` metadata
 * (`startLine`, `endLine`, `blockKind`, `blockOrdinal`, `headingPath`) and safe inline ASTs.
 */
export function parseMarkdownBlocks(source: string): ParsedMarkdownDoc {
  // Match Rust line counting: strip single trailing `\n` from normalized `\r\n` lines.
  const normalized = source.replace(/\r\n/g, "\n");
  if (normalized.length === 0) {
    return { blocks: [], headings: [], lineCount: 0 };
  }
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");

  const blocks: ParsedMarkdownBlock[] = [];
  const headings: ParsedMarkdownDoc["headings"] = [];
  const headingStack: Array<{ level: number; text: string }> = [];

  const currentHeadingPath = () => headingStack.map((h) => h.text);

  let i = frontMatterLineCount(lines);
  let ordinal = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // 1. Fenced code block (``` or ~~~)
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const fenceChar = fence[0]!;
      const info = fenceMatch[2]!.trim();
      if (!(fenceChar === "`" && info.includes("`"))) {
        const lang = info.split(/\s+/)[0] ?? "";
        const startLine = i + 1;
        const codeLines: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const candidate = lines[j]!.trim();
          if (
            candidate.startsWith(fenceChar.repeat(fence.length)) &&
            candidate.replace(new RegExp(`\\${fenceChar}`, "g"), "").trim() === ""
          ) {
            break;
          }
          codeLines.push(lines[j]!);
          j += 1;
        }
        const endIdx = j < lines.length ? j : lines.length - 1;
        const endLine = endIdx + 1;
        const code = codeLines.join("\n");
        const rawText = lines.slice(i, endIdx + 1).join("\n");
        blocks.push({
          blockKind: "code_block",
          blockOrdinal: ordinal,
          startLine,
          endLine,
          headingPath: currentHeadingPath(),
          rawText,
          plainText: code,
          lang,
          code,
        });
        ordinal += 1;
        i = endIdx + 1;
        continue;
      }
    }

    // 2. Display math block ($$ ... $$)
    const trimmed = line.trim();
    if (trimmed.startsWith("$$")) {
      const startLine = i + 1;
      let endIdx = i;
      let tex = "";
      if (trimmed.length > 2 && trimmed.endsWith("$$")) {
        tex = trimmed.slice(2, -2).trim();
      } else {
        const bodyLines: string[] = [];
        const firstRest = trimmed.slice(2).trim();
        if (firstRest) {
          bodyLines.push(firstRest);
        }
        let j = i + 1;
        while (j < lines.length) {
          const t = lines[j]!.trim();
          if (t.endsWith("$$")) {
            const before = t.slice(0, -2).trim();
            if (before) {
              bodyLines.push(before);
            }
            endIdx = j;
            break;
          }
          bodyLines.push(lines[j]!);
          endIdx = j;
          j += 1;
        }
        tex = bodyLines.join("\n");
      }
      const endLine = endIdx + 1;
      const rawText = lines.slice(i, endIdx + 1).join("\n");
      blocks.push({
        blockKind: "math_block",
        blockOrdinal: ordinal,
        startLine,
        endLine,
        headingPath: currentHeadingPath(),
        rawText,
        plainText: tex,
        tex,
      });
      ordinal += 1;
      i = endIdx + 1;
      continue;
    }

    // 3. ATX Heading (# .. ######)
    const headingMatch = ATX_HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const contentText = (headingMatch[2] ?? "").trim();
      const inline = parseInlineTokens(contentText);
      const plainText = inlineTokensToPlainText(inline);
      while (
        headingStack.length > 0 &&
        headingStack[headingStack.length - 1]!.level >= level
      ) {
        headingStack.pop();
      }
      headingStack.push({ level, text: plainText });
      const headingPath = currentHeadingPath();
      const startLine = i + 1;
      blocks.push({
        blockKind: "heading",
        blockOrdinal: ordinal,
        startLine,
        endLine: startLine,
        headingPath,
        rawText: line,
        plainText,
        level,
        inline,
      });
      headings.push({
        level,
        text: plainText,
        startLine,
        blockOrdinal: ordinal,
        headingPath,
      });
      ordinal += 1;
      i += 1;
      continue;
    }

    // 4. Thematic break (---, ***, ___)
    if (THEMATIC_BREAK_RE.test(line)) {
      const startLine = i + 1;
      blocks.push({
        blockKind: "thematic_break",
        blockOrdinal: ordinal,
        startLine,
        endLine: startLine,
        headingPath: currentHeadingPath(),
        rawText: line,
        plainText: "",
      });
      ordinal += 1;
      i += 1;
      continue;
    }

    // 5. GFM Table
    if (isTableStart(lines, i)) {
      const startLine = i + 1;
      const rawHeaderCells = splitTableRow(lines[i]!);
      const alignments = parseTableAlignments(lines[i + 1]!);
      const headers = rawHeaderCells.map((c) => parseInlineTokens(c));
      const rows: InlineToken[][][] = [];
      const plainParts = [
        headers.map((h) => inlineTokensToPlainText(h)).join(" | "),
      ];

      let j = i + 2;
      while (j < lines.length) {
        const rowLine = lines[j]!;
        if (
          rowLine.trim() === "" ||
          !rowLine.includes("|") ||
          ATX_HEADING_RE.test(rowLine) ||
          FENCE_OPEN_RE.test(rowLine) ||
          BLOCKQUOTE_RE.test(rowLine)
        ) {
          break;
        }
        const cells = splitTableRow(rowLine);
        const normalizedCells = headers.map((_, colIdx) =>
          parseInlineTokens(cells[colIdx] ?? "")
        );
        rows.push(normalizedCells);
        plainParts.push(
          normalizedCells.map((c) => inlineTokensToPlainText(c)).join(" | ")
        );
        j += 1;
      }

      const endIdx = j - 1;
      blocks.push({
        blockKind: "table",
        blockOrdinal: ordinal,
        startLine,
        endLine: endIdx + 1,
        headingPath: currentHeadingPath(),
        rawText: lines.slice(i, endIdx + 1).join("\n"),
        plainText: plainParts.join("\n"),
        headers,
        alignments,
        rows,
      });
      ordinal += 1;
      i = endIdx + 1;
      continue;
    }

    // 6. Blockquote (> ...)
    const quoteMatch = BLOCKQUOTE_RE.exec(line);
    if (quoteMatch) {
      const startLine = i + 1;
      const quotedLines: string[] = [quoteMatch[1]!];
      let j = i + 1;
      while (j < lines.length) {
        const nextMatch = BLOCKQUOTE_RE.exec(lines[j]!);
        if (!nextMatch) break;
        quotedLines.push(nextMatch[1]!);
        j += 1;
      }
      const endIdx = j - 1;
      const joined = quotedLines.join(" ").trim();
      const inline = parseInlineTokens(joined);
      blocks.push({
        blockKind: "blockquote",
        blockOrdinal: ordinal,
        startLine,
        endLine: endIdx + 1,
        headingPath: currentHeadingPath(),
        rawText: lines.slice(i, endIdx + 1).join("\n"),
        plainText: inlineTokensToPlainText(inline),
        inline,
      });
      ordinal += 1;
      i = endIdx + 1;
      continue;
    }

    // 7. List item (unordered or ordered)
    const unorderedMatch = UNORDERED_LIST_RE.exec(line);
    const orderedMatch = !unorderedMatch ? ORDERED_LIST_RE.exec(line) : null;
    if (unorderedMatch || orderedMatch) {
      const startLine = i + 1;
      const ordered = Boolean(orderedMatch);
      const indent = (unorderedMatch ? unorderedMatch[1]! : orderedMatch![1]!)
        .length;
      const startNumber = ordered ? Number.parseInt(orderedMatch![2]!, 10) : 1;
      let bodyText = unorderedMatch ? unorderedMatch[3]! : orderedMatch![3]!;
      let checked: boolean | null = null;
      const taskMatch = TASK_PREFIX_RE.exec(bodyText);
      if (taskMatch) {
        checked = taskMatch[1]!.toLowerCase() === "x";
        bodyText = taskMatch[2]!;
      }

      const itemLines: string[] = [bodyText];
      let j = i + 1;
      while (j < lines.length && !isBlockInterrupt(lines, j)) {
        itemLines.push(lines[j]!.trim());
        j += 1;
      }
      const endIdx = j - 1;
      const inline = parseInlineTokens(itemLines.join(" "));
      blocks.push({
        blockKind: "list_item",
        blockOrdinal: ordinal,
        startLine,
        endLine: endIdx + 1,
        headingPath: currentHeadingPath(),
        rawText: lines.slice(i, endIdx + 1).join("\n"),
        plainText: inlineTokensToPlainText(inline),
        ordered,
        startNumber,
        checked,
        indent,
        inline,
      });
      ordinal += 1;
      i = endIdx + 1;
      continue;
    }

    // 8. Paragraph
    const startLine = i + 1;
    const paraLines: string[] = [line];
    let j = i + 1;
    while (j < lines.length && !isBlockInterrupt(lines, j)) {
      paraLines.push(lines[j]!);
      j += 1;
    }
    const endIdx = j - 1;
    const joined = paraLines.map((l) => l.trim()).join(" ");
    const inline = parseInlineTokens(joined);
    blocks.push({
      blockKind: "paragraph",
      blockOrdinal: ordinal,
      startLine,
      endLine: endIdx + 1,
      headingPath: currentHeadingPath(),
      rawText: lines.slice(i, endIdx + 1).join("\n"),
      plainText: inlineTokensToPlainText(inline),
      inline,
    });
    ordinal += 1;
    i = endIdx + 1;
  }

  return {
    blocks,
    headings,
    lineCount: lines.length,
  };
}
