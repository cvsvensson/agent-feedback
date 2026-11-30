import * as path from "node:path";
import type {
  AnchorSelector,
  ArtifactAnchor,
  ArtifactTarget,
  DiffBasis,
  DiffChangeKind,
  DiffSide,
  FeedbackDetail,
  FeedbackSummary,
  GitDiffFileSummary,
  LineSpan,
  MediaType,
  SafeRelativePath,
  TextQuote,
} from "@agent-feedback/protocol";

export interface UriLike {
  scheme: string;
  path: string;
  fsPath?: string;
  query?: string;
}

export interface PositionLike {
  line: number;
  character: number;
}

export interface RangeLike {
  start: PositionLike;
  end: PositionLike;
}

export interface DiffTabContext {
  isOriginalSide?: boolean;
  originalUri?: UriLike;
  modifiedUri?: UriLike;
  headOid?: string;
}

export interface ParsedGitUri {
  fsPath: string;
  ref: string;
}

export interface CommentThreadTarget {
  scheme: "file" | "git";
  fsPath: string;
  gitQuery?: string;
  span: LineSpan | null;
}

const DEFAULT_QUOTE_CONTEXT_CHARS = 150;
const MARKDOWN_EXTENSIONS = new Set(["md", "qmd", "mdx"]);
const RASTER_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

function isWindowsStylePath(candidate: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\");
}

function normalizeDrivePrefix(p: string): string {
  if (/^[A-Z]:/.test(p)) {
    return p[0].toLowerCase() + p.slice(1);
  }
  return p;
}

function stripLeadingSlashBeforeWindowsDrive(uriPath: string): string {
  if (/^\/[a-zA-Z]:[\\/]/.test(uriPath)) {
    return uriPath.slice(1);
  }
  return uriPath;
}

function validateSafeRelativePath(posixRel: string): SafeRelativePath | null {
  if (
    !posixRel ||
    posixRel.includes("\\") ||
    posixRel.startsWith("/") ||
    posixRel.endsWith("/")
  ) {
    return null;
  }
  if (/^[a-zA-Z]:/.test(posixRel)) {
    return null;
  }
  if (/[\0-\x1f\x7f]/.test(posixRel)) {
    return null;
  }
  const segments = posixRel.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return null;
    }
  }
  if (posixRel === ".agent-feedback" || posixRel.startsWith(".agent-feedback/")) {
    return null;
  }
  return posixRel;
}

/**
 * Normalizes a local filesystem path into a validated `SafeRelativePath` inside `workspaceRoot`.
 * Rejects outside-workspace paths, traversal segments, and `.agent-feedback/` internal files.
 */
export function normalizeToWorkspaceRelativePath(
  workspaceRoot: string,
  candidatePath: string
): SafeRelativePath | null {
  if (!workspaceRoot || !candidatePath) {
    return null;
  }

  const useWin32 =
    isWindowsStylePath(workspaceRoot) || isWindowsStylePath(candidatePath);
  const pathImpl = useWin32 ? path.win32 : path.posix;

  const cleanRoot = useWin32
    ? normalizeDrivePrefix(pathImpl.resolve(workspaceRoot))
    : pathImpl.resolve(workspaceRoot);
  const rawCandidate = stripLeadingSlashBeforeWindowsDrive(candidatePath);
  const cleanTarget = useWin32
    ? normalizeDrivePrefix(pathImpl.resolve(cleanRoot, rawCandidate))
    : pathImpl.resolve(cleanRoot, rawCandidate);

  const rel = pathImpl.relative(cleanRoot, cleanTarget);
  if (!rel || rel.startsWith("..") || pathImpl.isAbsolute(rel)) {
    return null;
  }

  const posixRel = useWin32 ? rel.replace(/\\/g, "/") : rel;
  return validateSafeRelativePath(posixRel);
}

/**
 * Resolves a validated `SafeRelativePath` back into an absolute path jailed under `workspaceRoot`.
 */
export function resolveSafeWorkspaceAbsPath(
  workspaceRoot: string,
  relPath: string
): string | null {
  if (!workspaceRoot || !relPath) {
    return null;
  }
  if (relPath.includes("\\")) {
    return null;
  }
  const trimmed = relPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.endsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  if (/[\0-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    return null;
  }

  const useWin32 = isWindowsStylePath(workspaceRoot);
  const pathImpl = useWin32 ? path.win32 : path.posix;
  const cleanRoot = useWin32
    ? normalizeDrivePrefix(pathImpl.resolve(workspaceRoot))
    : pathImpl.resolve(workspaceRoot);
  const joined = pathImpl.resolve(cleanRoot, ...segments);
  const relBack = pathImpl.relative(cleanRoot, joined);
  if (!relBack || relBack.startsWith("..") || pathImpl.isAbsolute(relBack)) {
    return null;
  }
  return joined;
}

/**
 * Joins a workspace-relative POSIX path onto `workspaceRoot` using the host platform separator.
 */
export function joinWorkspaceRelPath(
  workspaceRoot: string,
  relPath: SafeRelativePath
): string {
  const useWin32 = isWindowsStylePath(workspaceRoot);
  const pathImpl = useWin32 ? path.win32 : path.posix;
  return pathImpl.join(workspaceRoot, ...relPath.split("/"));
}

/**
 * Infers `MediaType` from file extension matching `crates/feedback-app/src/paths.rs`.
 */
export function inferMediaTypeFromPath(relPath: string): MediaType {
  const base = relPath.split("/").pop() ?? relPath;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) {
    return "text";
  }
  const ext = base.slice(dotIdx + 1).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(ext)) {
    return "markdown";
  }
  if (ext === "pdf") {
    return "pdf";
  }
  if (ext === "svg") {
    return "svg";
  }
  if (RASTER_IMAGE_EXTENSIONS.has(ext)) {
    return "raster_image";
  }
  return "text";
}

export function isMarkdownPath(relPath: string): boolean {
  return inferMediaTypeFromPath(relPath) === "markdown";
}

export function isImagePath(relPath: string): boolean {
  const media = inferMediaTypeFromPath(relPath);
  return media === "raster_image" || media === "svg";
}

export function isPdfPath(relPath: string): boolean {
  return inferMediaTypeFromPath(relPath) === "pdf";
}

/**
 * Parses VS Code's `git:` URI query JSON (`{"path":"...","ref":"..."}`).
 */
export function parseGitUriQuery(
  query: string | undefined,
  uriPath?: string
): ParsedGitUri | null {
  if (query && query.trim().length > 0) {
    const candidates = [query];
    try {
      const decoded = decodeURIComponent(query);
      if (decoded !== query) {
        candidates.push(decoded);
      }
    } catch {
      // Ignore invalid percent-encoding and try raw string.
    }

    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate) as {
          path?: unknown;
          ref?: unknown;
        };
        if (parsed && typeof parsed === "object") {
          const fsPath =
            typeof parsed.path === "string" && parsed.path.length > 0
              ? parsed.path
              : stripLeadingSlashBeforeWindowsDrive(uriPath ?? "");
          const ref = typeof parsed.ref === "string" ? parsed.ref : "";
          if (fsPath) {
            return { fsPath, ref };
          }
        }
      } catch {
        // Fall through to uriPath fallback.
      }
    }
  }

  if (uriPath) {
    const fsPath = stripLeadingSlashBeforeWindowsDrive(uriPath);
    if (fsPath) {
      return { fsPath, ref: "" };
    }
  }

  return null;
}

/**
 * Extracts the workspace-relative path for a `file:` or `git:` URI, or `null`
 * if the URI does not point to a reviewable workspace file.
 */
export function uriToWorkspaceRelativePath(
  uri: UriLike,
  workspaceRoot: string
): SafeRelativePath | null {
  if (uri.scheme === "file") {
    const fsPath = uri.fsPath ?? stripLeadingSlashBeforeWindowsDrive(uri.path);
    return normalizeToWorkspaceRelativePath(workspaceRoot, fsPath);
  }

  if (uri.scheme === "git") {
    const parsed = parseGitUriQuery(uri.query, uri.fsPath ?? uri.path);
    if (!parsed) {
      return null;
    }
    return normalizeToWorkspaceRelativePath(workspaceRoot, parsed.fsPath);
  }

  return null;
}

/**
 * Converts a 0-based VS Code `Range` / `Selection` into a 1-based inclusive `LineSpan`
 * with optional 0-based UTF-16 code-unit columns (`DESIGN.md §3.1`).
 */
export function rangeToLineSpan(range: RangeLike): LineSpan {
  const forward =
    range.start.line < range.end.line ||
    (range.start.line === range.end.line &&
      range.start.character <= range.end.character);

  const start = forward ? range.start : range.end;
  const end = forward ? range.end : range.start;

  const startLine0 = Math.max(0, Math.floor(start.line));
  const endLine0 = Math.max(startLine0, Math.floor(end.line));
  const startChar = Math.max(0, Math.floor(start.character));
  const endChar = Math.max(0, Math.floor(end.character));

  // Collapsed cursor: anchor to the whole line so quote extraction captures line text.
  if (startLine0 === endLine0 && startChar === endChar) {
    return {
      start_line: startLine0 + 1,
      end_line: startLine0 + 1,
      start_col: null,
      end_col: null,
    };
  }

  // Multi-line selection ending at col 0 of the following line (e.g. triple-click):
  // exclude the trailing empty boundary line so `end_line` stays inclusive.
  if (endLine0 > startLine0 && endChar === 0) {
    return {
      start_line: startLine0 + 1,
      end_line: endLine0,
      start_col: startChar > 0 ? startChar : null,
      end_col: null,
    };
  }

  return {
    start_line: startLine0 + 1,
    end_line: endLine0 + 1,
    start_col: startChar,
    end_col: endChar,
  };
}

/**
 * Converts a 1-based `LineSpan` back into a 0-based VS Code `RangeLike`.
 */
export function lineSpanToRange(
  span: LineSpan,
  lineCount?: number,
  lineLengthAt?: (line0: number) => number
): RangeLike {
  const maxLine0 =
    lineCount !== undefined && lineCount > 0 ? lineCount - 1 : undefined;

  let startLine0 = Math.max(0, span.start_line - 1);
  let endLine0 = Math.max(startLine0, span.end_line - 1);

  if (maxLine0 !== undefined) {
    startLine0 = Math.min(startLine0, maxLine0);
    endLine0 = Math.min(endLine0, maxLine0);
  }

  const startCol = span.start_col != null ? Math.max(0, span.start_col) : 0;
  let endCol: number;
  if (span.end_col != null) {
    endCol = Math.max(0, span.end_col);
  } else if (lineLengthAt) {
    endCol = Math.max(0, lineLengthAt(endLine0));
  } else {
    endCol = 0;
  }

  if (lineLengthAt) {
    const clampedStart = Math.min(startCol, Math.max(0, lineLengthAt(startLine0)));
    const clampedEnd = Math.min(endCol, Math.max(0, lineLengthAt(endLine0)));
    if (startLine0 === endLine0 && clampedEnd < clampedStart) {
      return {
        start: { line: startLine0, character: clampedStart },
        end: { line: endLine0, character: clampedStart },
      };
    }
    return {
      start: { line: startLine0, character: clampedStart },
      end: { line: endLine0, character: clampedEnd },
    };
  }

  if (startLine0 === endLine0 && endCol < startCol) {
    return {
      start: { line: startLine0, character: startCol },
      end: { line: endLine0, character: startCol },
    };
  }

  return {
    start: { line: startLine0, character: startCol },
    end: { line: endLine0, character: endCol },
  };
}

function computeLineOffsets(source: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let pos = 0;
  const len = source.length;

  while (pos < len) {
    const nl = source.indexOf("\n", pos);
    if (nl === -1) {
      ranges.push({ start: pos, end: len });
      break;
    }
    const contentEnd = nl > pos && source.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    ranges.push({ start: pos, end: contentEnd });
    pos = nl + 1;
  }

  if (ranges.length === 0) {
    ranges.push({ start: 0, end: 0 });
  }
  return ranges;
}

/**
 * Extracts `{ exact, prefix, suffix }` in UTF-16 indices matching `LineSpan` semantics.
 */
export function extractQuoteFromText(
  documentText: string,
  span: LineSpan,
  contextChars = DEFAULT_QUOTE_CONTEXT_CHARS
): TextQuote {
  const lines = computeLineOffsets(documentText);
  const startLineIdx = Math.max(
    0,
    Math.min(lines.length - 1, span.start_line - 1)
  );
  const endLineIdx = Math.max(
    startLineIdx,
    Math.min(lines.length - 1, span.end_line - 1)
  );

  const sLine = lines[startLineIdx];
  const eLine = lines[endLineIdx];

  const startOffset =
    span.start_col != null
      ? Math.min(sLine.end, sLine.start + Math.max(0, span.start_col))
      : sLine.start;
  const endOffset =
    span.end_col != null
      ? Math.min(eLine.end, eLine.start + Math.max(0, span.end_col))
      : eLine.end;

  const safeStart = Math.min(startOffset, endOffset);
  const safeEnd = Math.max(startOffset, endOffset);

  const exact = documentText.slice(safeStart, safeEnd);

  const prefixSliceStart = Math.max(0, safeStart - contextChars * 2);
  const prefixChars = Array.from(documentText.slice(prefixSliceStart, safeStart));
  const prefix = prefixChars.slice(-contextChars).join("");

  const suffixChars = Array.from(
    documentText.slice(safeEnd, safeEnd + contextChars * 2)
  );
  const suffix = suffixChars.slice(0, contextChars).join("");

  return { exact, prefix, suffix };
}

function inferDiffSideAndBasis(
  gitUri: ParsedGitUri,
  diffContext?: DiffTabContext,
  knownDiff?: GitDiffFileSummary
): {
  side: DiffSide;
  basis: DiffBasis;
  changeKind: DiffChangeKind;
  oldPath: SafeRelativePath | null;
} {
  if (knownDiff) {
    const side: DiffSide =
      diffContext?.isOriginalSide === false
        ? "new"
        : gitUri.ref === ""
          ? "new"
          : "old";
    return {
      side,
      basis: knownDiff.basis,
      changeKind: knownDiff.change_kind,
      oldPath: knownDiff.old_path ?? null,
    };
  }

  const origRef =
    diffContext?.originalUri?.scheme === "git"
      ? parseGitUriQuery(
          diffContext.originalUri.query,
          diffContext.originalUri.fsPath ?? diffContext.originalUri.path
        )?.ref
      : undefined;
  const modRef =
    diffContext?.modifiedUri?.scheme === "git"
      ? parseGitUriQuery(
          diffContext.modifiedUri.query,
          diffContext.modifiedUri.fsPath ?? diffContext.modifiedUri.path
        )?.ref
      : undefined;

  const headOid = diffContext?.headOid?.trim() || "HEAD";
  const ref = gitUri.ref;

  if (ref === "~") {
    return {
      side: "old",
      basis: { kind: "working_tree_vs_index" },
      changeKind: "modified",
      oldPath: null,
    };
  }

  if (ref === "") {
    return {
      side: diffContext?.isOriginalSide === true ? "old" : "new",
      basis: { kind: "staged_vs_head", head_oid: headOid },
      changeKind: "modified",
      oldPath: null,
    };
  }

  if (ref === "HEAD") {
    const basis: DiffBasis =
      modRef === ""
        ? { kind: "staged_vs_head", head_oid: headOid }
        : { kind: "working_tree_vs_head", head_oid: headOid };
    return {
      side: diffContext?.isOriginalSide === false ? "new" : "old",
      basis,
      changeKind: "modified",
      oldPath: null,
    };
  }

  // Commit OID / branch ref
  if (origRef && modRef && origRef !== modRef) {
    return {
      side: diffContext?.isOriginalSide === false ? "new" : "old",
      basis: {
        kind: "commit_range",
        base_oid: origRef,
        head_oid: modRef,
      },
      changeKind: "modified",
      oldPath: null,
    };
  }

  const side: DiffSide = diffContext?.isOriginalSide === false ? "new" : "old";
  return {
    side,
    basis: {
      kind: "commit_range",
      base_oid: origRef || ref,
      head_oid: modRef || headOid || ref,
    },
    changeKind: "modified",
    oldPath: null,
  };
}

/**
 * Builds a validated `ArtifactAnchor` (`WorkspaceFile` + `TextRange`/`WholeArtifact` or
 * `GitDiffEntry` + `DiffRange`) from a VS Code editor URI and optional selection range.
 */
export function uriAndRangeToAnchor(input: {
  uri: UriLike;
  workspaceRoot: string;
  range?: RangeLike;
  documentText?: string;
  diffContext?: DiffTabContext;
  knownDiff?: GitDiffFileSummary;
}): ArtifactAnchor | null {
  const relPath = uriToWorkspaceRelativePath(input.uri, input.workspaceRoot);
  if (!relPath) {
    return null;
  }

  const mediaType = inferMediaTypeFromPath(relPath);
  const span = input.range ? rangeToLineSpan(input.range) : null;
  const quote: TextQuote =
    span && input.documentText !== undefined
      ? extractQuoteFromText(input.documentText, span)
      : { exact: "", prefix: "", suffix: "" };

  if (input.uri.scheme === "file") {
    const target: ArtifactTarget = {
      kind: "workspace_file",
      path: relPath,
      media_type: mediaType,
    };

    const isTextual =
      mediaType === "text" || mediaType === "markdown" || mediaType === "svg";
    const selector: AnchorSelector =
      span && isTextual
        ? {
            kind: "text_range",
            lines: span,
            quote,
          }
        : { kind: "whole_artifact" };

    return { target, selector };
  }

  if (input.uri.scheme === "git") {
    const parsed = parseGitUriQuery(
      input.uri.query,
      input.uri.fsPath ?? input.uri.path
    );
    if (!parsed) {
      return null;
    }

    const { side, basis, changeKind, oldPath } = inferDiffSideAndBasis(
      parsed,
      input.diffContext,
      input.knownDiff
    );

    const target: ArtifactTarget = {
      kind: "git_diff_entry",
      new_path: relPath,
      old_path: oldPath,
      change_kind: changeKind,
      basis,
      media_type: mediaType,
    };

    if (!span) {
      return {
        target,
        selector: { kind: "whole_artifact" },
      };
    }

    const selector: AnchorSelector =
      side === "new"
        ? {
            kind: "diff_range",
            side: "new",
            old_lines: null,
            new_lines: span,
            hunk_header: null,
            quote,
          }
        : {
            kind: "diff_range",
            side: "old",
            old_lines: span,
            new_lines: null,
            hunk_header: null,
            quote,
          };

    return { target, selector };
  }

  return null;
}

/**
 * Picks the active `AnchorSelector` (preferring live `AnchorResolution.resolved_selector`
 * when present so shifted threads track line edits).
 */
export function effectiveSelector(detail: FeedbackDetail): AnchorSelector {
  const resolved = detail.resolution?.resolved_selector;
  if (resolved && resolved.kind === detail.item.anchor.selector.kind) {
    return resolved;
  }
  return detail.item.anchor.selector;
}

function diffBasisToGitRef(basis: DiffBasis, side: "old" | "new"): string | null {
  switch (basis.kind) {
    case "working_tree_vs_index":
      return side === "old" ? "~" : null;
    case "working_tree_vs_head":
      return side === "old" ? "HEAD" : null;
    case "staged_vs_head":
      return side === "old" ? "HEAD" : "";
    case "commit_range":
      return side === "old" ? basis.base_oid : basis.head_oid;
  }
}

/**
 * Maps a persisted `FeedbackDetail` (`TextRange`, `MarkdownBlock.source_lines`,
 * `WholeArtifact`, or `DiffRange`) back into a VS Code URI target and line span.
 * Returns `null` for `PdfText` / `SpatialRegion` (handled by custom webview editors).
 */
export function detailToCommentTarget(
  detail: FeedbackDetail,
  workspaceRoot: string
): CommentThreadTarget | null {
  const target = detail.item.anchor.target;
  const selector = effectiveSelector(detail);

  if (selector.kind === "pdf_text" || selector.kind === "spatial_region") {
    return null;
  }

  if (target.kind === "workspace_file") {
    const absPath = joinWorkspaceRelPath(workspaceRoot, target.path);
    let span: LineSpan | null = null;
    if (selector.kind === "text_range") {
      span = selector.lines;
    } else if (selector.kind === "markdown_block") {
      span = selector.source_lines ?? null;
    } else if (selector.kind === "whole_artifact") {
      span = null;
    } else {
      return null;
    }

    return {
      scheme: "file",
      fsPath: absPath,
      span,
    };
  }

  if (target.kind === "git_diff_entry") {
    if (selector.kind === "whole_artifact") {
      const absPath = joinWorkspaceRelPath(workspaceRoot, target.new_path);
      const ref = diffBasisToGitRef(target.basis, "new");
      if (ref === null) {
        return { scheme: "file", fsPath: absPath, span: null };
      }
      return {
        scheme: "git",
        fsPath: absPath,
        gitQuery: JSON.stringify({ path: absPath, ref }),
        span: null,
      };
    }

    if (selector.kind !== "diff_range") {
      return null;
    }

    const useOld =
      selector.side === "old" ||
      (selector.side !== "new" && !selector.new_lines && !!selector.old_lines);
    const chosenSide: "old" | "new" = useOld ? "old" : "new";
    const span = useOld
      ? (selector.old_lines ?? null)
      : (selector.new_lines ?? null);
    const relPath =
      chosenSide === "old" && target.old_path ? target.old_path : target.new_path;
    const absPath = joinWorkspaceRelPath(workspaceRoot, relPath);
    const ref = diffBasisToGitRef(target.basis, chosenSide);

    if (ref === null) {
      return {
        scheme: "file",
        fsPath: absPath,
        span,
      };
    }

    return {
      scheme: "git",
      fsPath: absPath,
      gitQuery: JSON.stringify({ path: absPath, ref }),
      span,
    };
  }

  return null;
}

/**
 * Formats open feedback threads into a concise, actionable prompt for AI coding agents.
 */
export function formatOpenFeedbackForAgent(
  workspaceName: string,
  items: readonly FeedbackSummary[]
): string {
  if (items.length === 0) {
    return `No open AgentFeedback threads in ${workspaceName}.`;
  }

  const lines: string[] = [
    `Please address the ${items.length} open AgentFeedback thread(s) in workspace \`${workspaceName}\`:`,
    "",
  ];

  for (const item of items) {
    const location = item.best_source_hint
      ? `${item.best_source_hint.path}:${item.best_source_hint.lines.start_line}-${item.best_source_hint.lines.end_line}`
      : item.target_summary;
    lines.push(`- **[${item.short_id}]** \`${location}\` (${item.selector_kind})`);
    if (item.quote_excerpt) {
      const singleLineQuote = item.quote_excerpt.replace(/\s+/g, " ").trim();
      lines.push(`  - Quote: \`${singleLineQuote}\``);
    }
    if (item.snapshot_rel_path) {
      lines.push(`  - Snapshot: \`${item.snapshot_rel_path}\``);
    }
    lines.push(`  - User comment: ${item.first_comment}`);
    if (item.last_comment && item.comment_count > 1) {
      lines.push(`  - Latest reply: ${item.last_comment}`);
    }
  }

  lines.push("");
  lines.push(
    "Use `get_feedback` / `resolve_feedback` (MCP) or `agent-feedback get` / `agent-feedback resolve` (CLI) as you fix each item."
  );
  return lines.join("\n");
}
