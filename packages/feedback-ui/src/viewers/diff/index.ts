import type {
  AnchorSelector,
  DiffHunk,
  DiffLine,
  DiffSide,
  FeedbackDetail,
  LineSpan,
  TextQuote,
  ThreadId,
} from "@agent-feedback/protocol";
import type {
  DraftAnchorInput,
  ViewerDescriptor,
  ViewerFactory,
  ViewerInstance,
  ViewerProps,
} from "@agent-feedback/protocol";
import { lineInSpan } from "../../core/selection.js";
import { inferCodeLang, tokenizeCodeLine } from "../../core/tokenizer.js";
import { clearChildren, el, focusNoScroll } from "../../ui/dom.js";
import { statusSlug } from "../../ui/format.js";
import { copyTextToClipboard, openContextMenu } from "../../ui/popover.js";
import {
  computeLocalReviewPosition,
  type ExtendedViewerCallbacks,
  getEffectiveSelector,
  highestPriorityStatus,
  renderCommentComposer,
  renderInlineThreadCard,
} from "../inline-widgets.js";

interface FlatDiffRow {
  rowIdx: number;
  hunkIdx: number;
  hunkHeader: string;
  line: DiffLine;
}

interface SplitDiffPair {
  pairIdx: number;
  hunkIdx: number;
  hunkHeader: string;
  left: FlatDiffRow | null;
  right: FlatDiffRow | null;
}

function getDiffContent(props: ViewerProps): {
  path: string;
  oldPath: string | null;
  changeKind: string;
  isBinary: boolean;
  hunks: DiffHunk[];
  oldRawUrl: string | null;
  newRawUrl: string | null;
} {
  if (props.content.kind === "diff") {
    return {
      path: props.content.new_path,
      oldPath: props.content.old_path ?? null,
      changeKind: props.content.change_kind,
      isBinary: props.content.is_binary,
      hunks: props.content.hunks ?? [],
      oldRawUrl: props.content.old_raw_url ?? null,
      newRawUrl: props.content.new_raw_url ?? null,
    };
  }
  return {
    path:
      props.target.kind === "git_diff_entry"
        ? props.target.new_path
        : "diff",
    oldPath: null,
    changeKind: "modified",
    isBinary: false,
    hunks: [],
    oldRawUrl: null,
    newRawUrl: null,
  };
}

function flattenDiffHunks(hunks: readonly DiffHunk[]): FlatDiffRow[] {
  const rows: FlatDiffRow[] = [];
  let rowIdx = 0;
  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx]!;
    for (const line of hunk.lines) {
      rows.push({
        rowIdx: rowIdx++,
        hunkIdx: hIdx,
        hunkHeader: hunk.header,
        line,
      });
    }
  }
  return rows;
}

function buildSplitPairs(rows: readonly FlatDiffRow[]): SplitDiffPair[] {
  const pairs: SplitDiffPair[] = [];
  let i = 0;
  let pairIdx = 0;

  while (i < rows.length) {
    const cur = rows[i]!;
    if (cur.line.kind === "context" || cur.line.kind === "no_newline") {
      pairs.push({
        pairIdx: pairIdx++,
        hunkIdx: cur.hunkIdx,
        hunkHeader: cur.hunkHeader,
        left: cur,
        right: cur,
      });
      i += 1;
      continue;
    }

    const deletions: FlatDiffRow[] = [];
    const additions: FlatDiffRow[] = [];
    const hunkIdx = cur.hunkIdx;
    const hunkHeader = cur.hunkHeader;

    while (
      i < rows.length &&
      rows[i]!.hunkIdx === hunkIdx &&
      (rows[i]!.line.kind === "deleted" || rows[i]!.line.kind === "added")
    ) {
      if (rows[i]!.line.kind === "deleted") {
        deletions.push(rows[i]!);
      } else {
        additions.push(rows[i]!);
      }
      i += 1;
    }

    const maxLen = Math.max(deletions.length, additions.length);
    for (let k = 0; k < maxLen; k++) {
      pairs.push({
        pairIdx: pairIdx++,
        hunkIdx,
        hunkHeader,
        left: deletions[k] ?? null,
        right: additions[k] ?? null,
      });
    }
  }

  return pairs;
}

function buildDiffQuote(
  allRows: readonly FlatDiffRow[],
  startRowIdx: number,
  endRowIdx: number
): TextQuote {
  const selected = allRows.slice(startRowIdx, endRowIdx + 1);
  const exact = selected.map((r) => r.line.content).join("\n");
  const prefix = allRows
    .slice(Math.max(0, startRowIdx - 4), startRowIdx)
    .map((r) => r.line.content)
    .join("\n")
    .slice(-150);
  const suffix = allRows
    .slice(endRowIdx + 1, endRowIdx + 5)
    .map((r) => r.line.content)
    .join("\n")
    .slice(0, 150);
  return { exact, prefix, suffix };
}

function buildDiffSelectorForRows(
  allRows: readonly FlatDiffRow[],
  startIdx: number,
  endIdx: number,
  preferredSide?: "old" | "new"
): AnchorSelector {
  const lo = Math.max(0, Math.min(startIdx, endIdx));
  const hi = Math.min(allRows.length - 1, Math.max(startIdx, endIdx));
  const slice = allRows.slice(lo, hi + 1);
  const quote = buildDiffQuote(allRows, lo, hi);
  const hunkHeader = slice[0]?.hunkHeader ?? null;

  const oldNums = slice
    .map((r) => r.line.old_line)
    .filter((n): n is number => typeof n === "number" && n >= 1);
  const newNums = slice
    .map((r) => r.line.new_line)
    .filter((n): n is number => typeof n === "number" && n >= 1);

  const old_lines: LineSpan | undefined =
    oldNums.length > 0
      ? {
          start_line: Math.min(...oldNums),
          end_line: Math.max(...oldNums),
        }
      : undefined;
  const new_lines: LineSpan | undefined =
    newNums.length > 0
      ? {
          start_line: Math.min(...newNums),
          end_line: Math.max(...newNums),
        }
      : undefined;

  const kinds = new Set(slice.map((r) => r.line.kind));

  if (preferredSide === "old" && old_lines && !kinds.has("added")) {
    return {
      kind: "diff_range",
      side: kinds.size === 1 && kinds.has("context") && new_lines ? "context" : "old",
      old_lines,
      new_lines:
        kinds.size === 1 && kinds.has("context") && new_lines
          ? new_lines
          : undefined,
      hunk_header: hunkHeader,
      quote,
    };
  }
  if (preferredSide === "new" && new_lines && !kinds.has("deleted")) {
    return {
      kind: "diff_range",
      side: kinds.size === 1 && kinds.has("context") && old_lines ? "context" : "new",
      old_lines:
        kinds.size === 1 && kinds.has("context") && old_lines
          ? old_lines
          : undefined,
      new_lines,
      hunk_header: hunkHeader,
      quote,
    };
  }

  if (kinds.size === 1 && kinds.has("deleted") && old_lines) {
    return {
      kind: "diff_range",
      side: "old",
      old_lines,
      hunk_header: hunkHeader,
      quote,
    };
  }
  if (kinds.size === 1 && kinds.has("added") && new_lines) {
    return {
      kind: "diff_range",
      side: "new",
      new_lines,
      hunk_header: hunkHeader,
      quote,
    };
  }
  if (kinds.size === 1 && kinds.has("context") && old_lines && new_lines) {
    return {
      kind: "diff_range",
      side: "context",
      old_lines,
      new_lines,
      hunk_header: hunkHeader,
      quote,
    };
  }

  return {
    kind: "diff_range",
    side: "hunk",
    old_lines: old_lines ?? null,
    new_lines: new_lines ?? null,
    hunk_header: hunkHeader ?? "@@",
    quote,
  };
}

function formatDiffAnchorLabel(sel: AnchorSelector): string {
  if (sel.kind !== "diff_range") return "Diff";
  if (sel.side === "old" && sel.old_lines) {
    return sel.old_lines.start_line === sel.old_lines.end_line
      ? `-${sel.old_lines.start_line}`
      : `-${sel.old_lines.start_line}..${sel.old_lines.end_line}`;
  }
  if (sel.side === "new" && sel.new_lines) {
    return sel.new_lines.start_line === sel.new_lines.end_line
      ? `+${sel.new_lines.start_line}`
      : `+${sel.new_lines.start_line}..${sel.new_lines.end_line}`;
  }
  if (sel.new_lines) {
    return `L${sel.new_lines.start_line}${sel.new_lines.end_line > sel.new_lines.start_line ? `–${sel.new_lines.end_line}` : ""}`;
  }
  if (sel.old_lines) {
    return `old L${sel.old_lines.start_line}`;
  }
  return sel.hunk_header ?? "Hunk";
}

function rowMatchesDiffSelector(
  row: FlatDiffRow,
  side: DiffSide,
  oldLines: LineSpan | null | undefined,
  newLines: LineSpan | null | undefined,
  hunkHeader: string | null | undefined
): boolean {
  if (side === "old") {
    return (
      typeof row.line.old_line === "number" &&
      Boolean(oldLines && lineInSpan(row.line.old_line, oldLines)) &&
      row.line.kind !== "added"
    );
  }
  if (side === "new") {
    return (
      typeof row.line.new_line === "number" &&
      Boolean(newLines && lineInSpan(row.line.new_line, newLines)) &&
      row.line.kind !== "deleted"
    );
  }
  if (side === "context") {
    const newMatch =
      typeof row.line.new_line === "number" &&
      Boolean(newLines && lineInSpan(row.line.new_line, newLines));
    const oldMatch =
      typeof row.line.old_line === "number" &&
      Boolean(oldLines && lineInSpan(row.line.old_line, oldLines));
    return newMatch || oldMatch;
  }
  const newMatch =
    typeof row.line.new_line === "number" &&
    Boolean(newLines && lineInSpan(row.line.new_line, newLines));
  const oldMatch =
    typeof row.line.old_line === "number" &&
    Boolean(oldLines && lineInSpan(row.line.old_line, oldLines));
  if (newLines || oldLines) {
    return newMatch || oldMatch;
  }
  return Boolean(hunkHeader && row.hunkHeader === hunkHeader);
}

function renderTokenizedText(content: string, lang: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (!content) {
    frag.appendChild(document.createTextNode(" "));
    return frag;
  }
  for (const tok of tokenizeCodeLine(content, lang)) {
    if (tok.kind === "plain") {
      frag.appendChild(document.createTextNode(tok.text));
    } else {
      frag.appendChild(el("span", { className: `af-tok-${tok.kind}` }, tok.text));
    }
  }
  return frag;
}

function getDiffTextSelection(tableHost: HTMLElement): {
  rawSelected: string;
  startRowIdx: number | null;
  endRowIdx: number | null;
} | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const rawSelected = sel.toString();
  if (!rawSelected.trim()) return null;

  const range = sel.getRangeAt(0);
  if (!tableHost.contains(range.commonAncestorContainer)) return null;

  const startEl =
    range.startContainer instanceof HTMLElement
      ? range.startContainer
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer instanceof HTMLElement
      ? range.endContainer
      : range.endContainer.parentElement;

  const startHost = startEl?.closest("[data-row-idx]") as HTMLElement | null;
  const endHost = endEl?.closest("[data-row-idx]") as HTMLElement | null;
  const startIdx = startHost
    ? Number.parseInt(startHost.dataset.rowIdx ?? "", 10)
    : Number.NaN;
  const endIdx = endHost
    ? Number.parseInt(endHost.dataset.rowIdx ?? "", 10)
    : Number.NaN;

  return {
    rawSelected,
    startRowIdx: Number.isNaN(startIdx) ? null : startIdx,
    endRowIdx: Number.isNaN(endIdx) ? null : endIdx,
  };
}

export const diffViewerFactory: ViewerFactory = {
  mount(container: HTMLElement, initialProps: ViewerProps): ViewerInstance {
    let props = initialProps;
    let diffView: "unified" | "split" =
      initialProps.viewMode === "split" ? "split" : "unified";

    let flatRows: FlatDiffRow[] = [];
    let splitPairs: SplitDiffPair[] = [];
    let renderedSig = "";

    let anchorRowIdx: number | null = null;
    let selectedRange: { start: number; end: number } | null = null;
    let isDragging = false;
    let dragStartIdx: number | null = null;

    let activeDraft: DraftAnchorInput | null = null;
    let activeDraftRowIdx: number | "whole" | null = null;
    let draftBody = "";

    const expandedThreadIds = new Set<ThreadId>();
    const replyDrafts = new Map<ThreadId, string>();

    const extInit = initialProps.callbacks as ExtendedViewerCallbacks;
    const externalHeaderHost = extInit.headerControlsHost ?? null;
    const standaloneTopStrip = externalHeaderHost
      ? null
      : el("div", { className: "af-top-strip af-viewer-top-strip" });
    const headerControlsTarget = externalHeaderHost ?? standaloneTopStrip!;

    const root = el("div", { className: "af-viewer-shell af-diff-viewer" });
    const scrollHost = el("div", { className: "af-diff-scroll" });
    const wholeSlot = el("div", { className: "af-whole-slot" });
    const tableHost = el("div", { className: "af-diff-table-host" });

    scrollHost.appendChild(wholeSlot);
    scrollHost.appendChild(tableHost);
    if (standaloneTopStrip) {
      root.appendChild(standaloneTopStrip);
    }
    root.appendChild(scrollHost);

    clearChildren(container);
    container.appendChild(root);

    const unifiedRowEls = new Map<number, HTMLTableRowElement>();
    const splitRowEls = new Map<number, HTMLTableRowElement>();
    const inlineRows: HTMLTableRowElement[] = [];

    function renderHeaderControls(): void {
      const info = getDiffContent(props);
      clearChildren(headerControlsTarget);
      if (info.isBinary) return;

      const toggle = el(
        "div",
        { className: "af-segmented" },
        el(
          "button",
          {
            type: "button",
            className: `af-seg-btn ${diffView === "unified" ? "is-active" : ""}`,
            onClick: () => setDiffView("unified"),
          },
          "Unified"
        ),
        el(
          "button",
          {
            type: "button",
            className: `af-seg-btn ${diffView === "split" ? "is-active" : ""}`,
            onClick: () => setDiffView("split"),
          },
          "Split"
        )
      );
      headerControlsTarget.appendChild(toggle);
    }

    function setDiffView(next: "unified" | "split"): void {
      if (diffView === next) return;
      diffView = next;
      const info = getDiffContent(props);
      root.dispatchEvent(
        new CustomEvent("af-view-mode-change", {
          detail: { path: info.path, mode: next },
          bubbles: true,
        })
      );
      renderDiffTable();
      syncDecorations();
      renderHeaderControls();
    }

    function openDraftForRowRange(
      startIdx: number,
      endIdx: number,
      preferredSide?: "old" | "new"
    ): void {
      if (props.readonly || flatRows.length === 0) return;
      const lo = Math.max(0, Math.min(startIdx, endIdx));
      const hi = Math.min(flatRows.length - 1, Math.max(startIdx, endIdx));
      selectedRange = { start: lo, end: hi };
      const selector = buildDiffSelectorForRows(
        flatRows,
        lo,
        hi,
        preferredSide
      );
      const draft: DraftAnchorInput = {
        target: props.target,
        selector,
      };
      activeDraft = draft;
      activeDraftRowIdx = hi;
      props.callbacks.onStartDraftAnchor(draft);
      syncDecorations();
    }

    function startWholeDiffDraft(): void {
      if (props.readonly) return;
      selectedRange = null;
      const draft: DraftAnchorInput = {
        target: props.target,
        selector: { kind: "whole_artifact" },
      };
      activeDraft = draft;
      activeDraftRowIdx = "whole";
      props.callbacks.onStartDraftAnchor(draft);
      syncDecorations();
    }

    function clearDraft(): void {
      activeDraft = null;
      activeDraftRowIdx = null;
      draftBody = "";
      selectedRange = null;
      syncDecorations();
    }

    function resolveReviewPos(threadId: ThreadId) {
      const ext = props.callbacks as ExtendedViewerCallbacks;
      return (
        ext.getThreadReviewPosition?.(threadId) ??
        computeLocalReviewPosition(props.threads, threadId)
      );
    }

    function stepThread(direction: "prev" | "next", threadId: ThreadId): void {
      const ext = props.callbacks as ExtendedViewerCallbacks;
      if (ext.onStepThread) {
        void ext.onStepThread(direction, threadId);
        return;
      }
      if (props.threads.length === 0) return;
      const idx = props.threads.findIndex((t) => t.item.id === threadId);
      const nextIdx =
        idx >= 0
          ? direction === "next"
            ? (idx + 1) % props.threads.length
            : (idx - 1 + props.threads.length) % props.threads.length
          : 0;
      props.callbacks.onSelectThread(props.threads[nextIdx]!.item.id);
    }

    function renderDiffTable(): void {
      const info = getDiffContent(props);
      const lang = inferCodeLang(info.path);
      flatRows = flattenDiffHunks(info.hunks);
      splitPairs = buildSplitPairs(flatRows);

      clearChildren(tableHost);
      unifiedRowEls.clear();
      splitRowEls.clear();

      if (info.isBinary) {
        tableHost.appendChild(
          el(
            "div",
            { className: "af-diff-binary-wrap" },
            el("p", { className: "af-diff-binary-note" }, "Binary file changed."),
            info.oldRawUrl || info.newRawUrl
              ? el(
                  "div",
                  { className: "af-diff-binary-imgs" },
                  info.oldRawUrl
                    ? el(
                        "div",
                        { className: "af-diff-binary-pane" },
                        el("span", { className: "af-diff-binary-badge" }, "BEFORE"),
                        el("img", { src: info.oldRawUrl, alt: "Old binary version" })
                      )
                    : null,
                  info.newRawUrl
                    ? el(
                        "div",
                        { className: "af-diff-binary-pane" },
                        el("span", { className: "af-diff-binary-badge" }, "AFTER"),
                        el("img", { src: info.newRawUrl, alt: "New binary version" })
                      )
                    : null
                )
              : null
          )
        );
        return;
      }

      if (info.hunks.length === 0) {
        tableHost.appendChild(
          el("div", { className: "af-stage-empty" }, el("p", {}, "No diff hunks."))
        );
        return;
      }

      const table = el("table", {
        className:
          diffView === "split"
            ? "af-diff-table af-diff-table-split"
            : "af-diff-table af-diff-table-unified",
      });
      const tbody = el("tbody", {});
      table.appendChild(tbody);

      if (diffView === "unified") {
        let lastHunkIdx = -1;
        for (const row of flatRows) {
          if (row.hunkIdx !== lastHunkIdx) {
            lastHunkIdx = row.hunkIdx;
            tbody.appendChild(
              el(
                "tr",
                { className: "af-diff-hunk-row" },
                el("td", { className: "af-diff-hunk-gutter" }, "@@"),
                el(
                  "td",
                  { colspan: "4", className: "af-diff-hunk-header af-mono" },
                  row.hunkHeader
                )
              )
            );
          }

          const sign =
            row.line.kind === "added"
              ? "+"
              : row.line.kind === "deleted"
                ? "-"
                : row.line.kind === "no_newline"
                  ? "\\"
                  : " ";

          const tr = el(
            "tr",
            {
              className: `af-diff-row af-diff-${row.line.kind}`,
              dataset: { rowIdx: String(row.rowIdx) },
              onContextMenu: (e: MouseEvent) => {
                if (props.readonly) return;
                e.preventDefault();
                const textSel = getDiffTextSelection(tableHost);
                if (textSel) {
                  const start =
                    textSel.startRowIdx !== null && textSel.endRowIdx !== null
                      ? Math.min(textSel.startRowIdx, textSel.endRowIdx)
                      : row.rowIdx;
                  const end =
                    textSel.startRowIdx !== null && textSel.endRowIdx !== null
                      ? Math.max(textSel.startRowIdx, textSel.endRowIdx)
                      : row.rowIdx;
                  openContextMenu(e.clientX, e.clientY, [
                    {
                      label: "Copy",
                      onSelect: () => {
                        void copyTextToClipboard(textSel.rawSelected);
                      },
                    },
                    {
                      label: "Add Feedback Comment",
                      onSelect: () => openDraftForRowRange(start, end),
                    },
                    {
                      label: "Add Feedback Comment on Whole File",
                      onSelect: () => startWholeDiffDraft(),
                    },
                  ]);
                  return;
                }

                const start =
                  selectedRange &&
                  row.rowIdx >= selectedRange.start &&
                  row.rowIdx <= selectedRange.end
                    ? selectedRange.start
                    : row.rowIdx;
                const end =
                  selectedRange &&
                  row.rowIdx >= selectedRange.start &&
                  row.rowIdx <= selectedRange.end
                    ? selectedRange.end
                    : row.rowIdx;
                openContextMenu(e.clientX, e.clientY, [
                  {
                    label: "Add Feedback Comment",
                    onSelect: () => openDraftForRowRange(start, end),
                  },
                  {
                    label: "Add Feedback Comment on Whole File",
                    onSelect: () => startWholeDiffDraft(),
                  },
                ]);
              },
            },
            el(
              "td",
              {
                className: "af-diff-gutter",
                title: "Click or drag to comment",
                onMouseDown: (e: MouseEvent) => {
                  if (e.button !== 0 || props.readonly) return;
                  e.preventDefault();
                  if (e.shiftKey && anchorRowIdx !== null) {
                    openDraftForRowRange(anchorRowIdx, row.rowIdx);
                  } else {
                    isDragging = true;
                    dragStartIdx = row.rowIdx;
                    anchorRowIdx = row.rowIdx;
                    selectedRange = { start: row.rowIdx, end: row.rowIdx };
                    syncSelectionClasses();
                  }
                },
                onMouseEnter: () => {
                  if (!isDragging || dragStartIdx === null) return;
                  selectedRange = {
                    start: Math.min(dragStartIdx, row.rowIdx),
                    end: Math.max(dragStartIdx, row.rowIdx),
                  };
                  syncSelectionClasses();
                },
              },
              el("span", { className: "af-gutter-dot" })
            ),
            el(
              "td",
              { className: "af-diff-num af-mono" },
              row.line.old_line ? String(row.line.old_line) : ""
            ),
            el(
              "td",
              { className: "af-diff-num af-mono" },
              row.line.new_line ? String(row.line.new_line) : ""
            ),
            el("td", { className: "af-diff-sign af-mono" }, sign),
            el(
              "td",
              { className: "af-code-cell" },
              renderTokenizedText(row.line.content, lang)
            )
          );
          unifiedRowEls.set(row.rowIdx, tr);
          tbody.appendChild(tr);
        }
      } else {
        let lastHunkIdx = -1;
        for (const pair of splitPairs) {
          if (pair.hunkIdx !== lastHunkIdx) {
            lastHunkIdx = pair.hunkIdx;
            tbody.appendChild(
              el(
                "tr",
                { className: "af-diff-hunk-row" },
                el(
                  "td",
                  { colspan: "6", className: "af-diff-hunk-header af-mono" },
                  pair.hunkHeader
                )
              )
            );
          }

          const left = pair.left;
          const right = pair.right;

          const makeSideCells = (
            sideRow: FlatDiffRow | null,
            side: "old" | "new"
          ): HTMLElement[] => {
            if (!sideRow) {
              return [
                el("td", { className: "af-diff-num af-diff-empty-cell" }, ""),
                el("td", { className: "af-diff-gutter af-diff-empty-cell" }, ""),
                el("td", { className: "af-code-cell af-diff-empty-cell" }, ""),
              ];
            }
            const lineNum =
              side === "old" ? sideRow.line.old_line : sideRow.line.new_line;
            const kindClass =
              sideRow.line.kind === "deleted" && side === "old"
                ? "af-diff-deleted"
                : sideRow.line.kind === "added" && side === "new"
                  ? "af-diff-added"
                  : "af-diff-context";

            return [
              el(
                "td",
                { className: `af-diff-num af-mono ${kindClass}` },
                lineNum ? String(lineNum) : ""
              ),
              el(
                "td",
                {
                  className: `af-diff-gutter ${kindClass}`,
                  title: !props.readonly
                    ? `Add Feedback Comment on ${side} line ${lineNum ?? ""}`
                    : undefined,
                  onClick: (e: MouseEvent) => {
                    if (props.readonly) return;
                    e.stopPropagation();
                    openDraftForRowRange(sideRow.rowIdx, sideRow.rowIdx, side);
                  },
                },
                el("span", { className: "af-gutter-dot" })
              ),
              el(
                "td",
                {
                  className: `af-code-cell ${kindClass}`,
                  dataset: { rowIdx: String(sideRow.rowIdx), diffSide: side },
                  onContextMenu: (e: MouseEvent) => {
                    if (props.readonly) return;
                    e.preventDefault();
                    const textSel = getDiffTextSelection(tableHost);
                    if (textSel) {
                      const start =
                        textSel.startRowIdx !== null && textSel.endRowIdx !== null
                          ? Math.min(textSel.startRowIdx, textSel.endRowIdx)
                          : sideRow.rowIdx;
                      const end =
                        textSel.startRowIdx !== null && textSel.endRowIdx !== null
                          ? Math.max(textSel.startRowIdx, textSel.endRowIdx)
                          : sideRow.rowIdx;
                      openContextMenu(e.clientX, e.clientY, [
                        {
                          label: "Copy",
                          onSelect: () => {
                            void copyTextToClipboard(textSel.rawSelected);
                          },
                        },
                        {
                          label: "Add Feedback Comment",
                          onSelect: () => openDraftForRowRange(start, end, side),
                        },
                        {
                          label: "Add Feedback Comment on Whole File",
                          onSelect: () => startWholeDiffDraft(),
                        },
                      ]);
                      return;
                    }
                    openContextMenu(e.clientX, e.clientY, [
                      {
                        label: "Add Feedback Comment",
                        onSelect: () =>
                          openDraftForRowRange(sideRow.rowIdx, sideRow.rowIdx, side),
                      },
                      {
                        label: "Add Feedback Comment on Whole File",
                        onSelect: () => startWholeDiffDraft(),
                      },
                    ]);
                  },
                },
                renderTokenizedText(sideRow.line.content, lang)
              ),
            ];
          };

          const tr = el(
            "tr",
            { className: "af-diff-split-row" },
            ...makeSideCells(left, "old"),
            ...makeSideCells(right, "new")
          );
          splitRowEls.set(pair.pairIdx, tr);
          tbody.appendChild(tr);
        }
      }

      tableHost.appendChild(table);
    }

    function syncSelectionClasses(): void {
      if (diffView !== "unified") return;
      for (const [idx, tr] of unifiedRowEls.entries()) {
        const isSel =
          selectedRange !== null &&
          idx >= selectedRange.start &&
          idx <= selectedRange.end;
        tr.classList.toggle("af-line-selected", isSel);
      }
    }

    function syncDecorations(): void {
      const prevTop = scrollHost.scrollTop;
      const prevLeft = scrollHost.scrollLeft;

      const activeEl =
        typeof document !== "undefined" ? document.activeElement : null;
      const activeDraftFocused = Boolean(
        activeEl && activeEl.classList.contains("af-inline-textarea")
      );
      const activeReplyThreadId =
        activeEl && activeEl.classList.contains("af-inline-reply-input")
          ? (activeEl.closest("[data-thread-id]") as HTMLElement | null)?.dataset
              .threadId ?? null
          : null;

      for (const row of inlineRows) {
        row.remove();
      }
      inlineRows.length = 0;
      clearChildren(wholeSlot);

      const wholeThreads: FeedbackDetail[] = [];
      const rowThreads = new Map<number, FeedbackDetail[]>();
      const endRowThreads = new Map<number, FeedbackDetail[]>();

      for (const detail of props.threads) {
        const sel = getEffectiveSelector(detail);
        if (sel.kind === "whole_artifact") {
          wholeThreads.push(detail);
          continue;
        }
        if (sel.kind !== "diff_range") {
          wholeThreads.push(detail);
          continue;
        }
        const matchedIndices = flatRows
          .filter((r) =>
            rowMatchesDiffSelector(
              r,
              sel.side,
              sel.old_lines,
              sel.new_lines,
              sel.hunk_header
            )
          )
          .map((r) => r.rowIdx);

        if (matchedIndices.length === 0) {
          wholeThreads.push(detail);
          continue;
        }
        for (const rIdx of matchedIndices) {
          const list = rowThreads.get(rIdx);
          if (list) list.push(detail);
          else rowThreads.set(rIdx, [detail]);
        }
        const lastIdx = matchedIndices[matchedIndices.length - 1]!;
        const endList = endRowThreads.get(lastIdx);
        if (endList) endList.push(detail);
        else endRowThreads.set(lastIdx, [detail]);
      }

      if (wholeThreads.length > 0 || activeDraftRowIdx === "whole") {
        for (const detail of wholeThreads) {
          const isSelected = props.selectedThreadId === detail.item.id;
          wholeSlot.appendChild(
            renderInlineThreadCard({
              detail,
              anchorLabel: "File",
              expanded: isSelected || expandedThreadIds.has(detail.item.id),
              selected: isSelected,
              readonly: props.readonly,
              reviewPosition: resolveReviewPos(detail.item.id),
              initialReplyText: replyDrafts.get(detail.item.id) ?? "",
              onReplyTextChange: (t) => replyDrafts.set(detail.item.id, t),
              onToggleExpand: (id) => {
                if (expandedThreadIds.has(id)) expandedThreadIds.delete(id);
                else expandedThreadIds.add(id);
                syncDecorations();
              },
              onStepThread: stepThread,
              callbacks: props.callbacks,
            })
          );
        }
        if (activeDraftRowIdx === "whole" && activeDraft) {
          wholeSlot.appendChild(
            renderCommentComposer({
              anchorLabel: "File",
              draft: activeDraft,
              initialBody: draftBody,
              onBodyChange: (b) => {
                draftBody = b;
              },
              onSubmitted: clearDraft,
              onCancel: clearDraft,
              callbacks: props.callbacks,
            })
          );
        }
      }

      if (diffView === "unified") {
        for (const [idx, tr] of unifiedRowEls.entries()) {
          const tList = rowThreads.get(idx) ?? [];
          const topStatus = highestPriorityStatus(tList);
          tr.classList.remove("af-line-open", "af-line-resolved");
          if (topStatus) {
            tr.classList.add(`af-line-${statusSlug(topStatus)}`);
          }
          const dot = tr.querySelector(".af-gutter-dot") as HTMLElement | null;
          if (dot) {
            dot.className = topStatus
              ? `af-gutter-dot af-dot-${statusSlug(topStatus)}`
              : "af-gutter-dot";
          }

          const endList = endRowThreads.get(idx) ?? [];
          const hasDraftHere = activeDraftRowIdx === idx && activeDraft !== null;
          if (endList.length > 0 || hasDraftHere) {
            const stack = buildInlineStack(endList, hasDraftHere);
            const inlineTr = el(
              "tr",
              { className: "af-inline-row" },
              el("td", { colspan: "5", className: "af-inline-cell" }, stack)
            );
            tr.after(inlineTr);
            inlineRows.push(inlineTr);
          }
        }
      } else {
        for (const pair of splitPairs) {
          const tr = splitRowEls.get(pair.pairIdx);
          if (!tr) continue;

          const matchedIndices = [pair.left?.rowIdx, pair.right?.rowIdx].filter(
            (n): n is number => n !== undefined
          );
          const dots = tr.querySelectorAll(".af-gutter-dot");
          const leftStatus =
            pair.left !== null
              ? highestPriorityStatus(rowThreads.get(pair.left.rowIdx) ?? [])
              : null;
          const rightStatus =
            pair.right !== null
              ? highestPriorityStatus(rowThreads.get(pair.right.rowIdx) ?? [])
              : null;
          if (dots[0]) {
            (dots[0] as HTMLElement).className = leftStatus
              ? `af-gutter-dot af-dot-${statusSlug(leftStatus)}`
              : "af-gutter-dot";
          }
          if (dots[1]) {
            (dots[1] as HTMLElement).className = rightStatus
              ? `af-gutter-dot af-dot-${statusSlug(rightStatus)}`
              : "af-gutter-dot";
          }

          const uniqueEndThreads: FeedbackDetail[] = [];
          const seen = new Set<ThreadId>();
          for (const rIdx of matchedIndices) {
            for (const d of endRowThreads.get(rIdx) ?? []) {
              if (!seen.has(d.item.id)) {
                seen.add(d.item.id);
                uniqueEndThreads.push(d);
              }
            }
          }
          const hasDraftHere =
            typeof activeDraftRowIdx === "number" &&
            matchedIndices.includes(activeDraftRowIdx) &&
            activeDraft !== null;

          if (uniqueEndThreads.length > 0 || hasDraftHere) {
            const stack = buildInlineStack(uniqueEndThreads, hasDraftHere);
            const inlineTr = el(
              "tr",
              { className: "af-inline-row" },
              el("td", { colspan: "6", className: "af-inline-cell" }, stack)
            );
            tr.after(inlineTr);
            inlineRows.push(inlineTr);
          }
        }
      }

      syncSelectionClasses();
      scrollHost.scrollTop = prevTop;
      scrollHost.scrollLeft = prevLeft;

      if (activeDraftFocused) {
        const ta = scrollHost.querySelector(
          ".af-inline-textarea"
        ) as HTMLTextAreaElement | null;
        focusNoScroll(ta);
      } else if (activeReplyThreadId) {
        const ta = scrollHost.querySelector(
          `[data-thread-id="${activeReplyThreadId}"] .af-inline-reply-input`
        ) as HTMLTextAreaElement | null;
        focusNoScroll(ta);
      }
    }

    function buildInlineStack(
      endList: readonly FeedbackDetail[],
      hasDraftHere: boolean
    ): HTMLElement {
      const stack = el("div", { className: "af-inline-stack" });
      for (const detail of endList) {
        const isSelected = props.selectedThreadId === detail.item.id;
        stack.appendChild(
          renderInlineThreadCard({
            detail,
            anchorLabel: formatDiffAnchorLabel(getEffectiveSelector(detail)),
            expanded: isSelected || expandedThreadIds.has(detail.item.id),
            selected: isSelected,
            readonly: props.readonly,
            reviewPosition: resolveReviewPos(detail.item.id),
            initialReplyText: replyDrafts.get(detail.item.id) ?? "",
            onReplyTextChange: (t) => replyDrafts.set(detail.item.id, t),
            onToggleExpand: (id) => {
              if (expandedThreadIds.has(id)) expandedThreadIds.delete(id);
              else expandedThreadIds.add(id);
              syncDecorations();
            },
            onStepThread: stepThread,
            callbacks: props.callbacks,
          })
        );
      }
      if (hasDraftHere && activeDraft) {
        stack.appendChild(
          renderCommentComposer({
            anchorLabel: formatDiffAnchorLabel(activeDraft.selector),
            draft: activeDraft,
            initialBody: draftBody,
            onBodyChange: (b) => {
              draftBody = b;
            },
            onSubmitted: clearDraft,
            onCancel: clearDraft,
            callbacks: props.callbacks,
          })
        );
      }
      return stack;
    }

    const onWindowMouseUp = () => {
      if (!isDragging) return;
      isDragging = false;
      dragStartIdx = null;
      if (selectedRange) {
        openDraftForRowRange(selectedRange.start, selectedRange.end);
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("mouseup", onWindowMouseUp);
    }

    const onComposerSubmit = () => {
      clearDraft();
    };
    root.addEventListener("af-submit-draft", onComposerSubmit);
    root.addEventListener("af-clear-inline-draft", clearDraft);

    const computeSig = (p: ViewerProps) => {
      const info = getDiffContent(p);
      return `${info.path}:${info.changeKind}:${info.hunks.length}:${info.hunks.map((h) => h.header + h.lines.length).join("|")}`;
    };

    renderedSig = computeSig(initialProps);
    if (initialProps.selectedThreadId) {
      expandedThreadIds.add(initialProps.selectedThreadId);
    }
    renderHeaderControls();
    renderDiffTable();
    syncDecorations();

    return {
      update(nextProps: ViewerProps): void {
        props = nextProps;
        if (nextProps.selectedThreadId) {
          expandedThreadIds.add(nextProps.selectedThreadId);
        }

        const nextSig = computeSig(nextProps);
        if (nextSig !== renderedSig) {
          renderedSig = nextSig;
          renderDiffTable();
        }
        renderHeaderControls();
        syncDecorations();
      },

      scrollToThread(id: ThreadId): void {
        expandedThreadIds.add(id);
        syncDecorations();
        const card = root.querySelector(
          `[data-thread-id="${id}"]`
        ) as HTMLElement | null;
        if (card && typeof card.scrollIntoView === "function") {
          card.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      },

      destroy(): void {
        if (typeof window !== "undefined") {
          window.removeEventListener("mouseup", onWindowMouseUp);
        }
        root.removeEventListener("af-submit-draft", onComposerSubmit);
        root.removeEventListener("af-clear-inline-draft", clearDraft);
        if (externalHeaderHost) {
          clearChildren(externalHeaderHost);
        }
        clearChildren(container);
      },
    };
  },
};

export const diffViewerDescriptor: ViewerDescriptor = {
  id: "diff",
  displayName: "Git Diff Viewer",
  priority: 10,
  supports(target) {
    return target.kind === "git_diff_entry";
  },
  async load() {
    return diffViewerFactory;
  },
};
