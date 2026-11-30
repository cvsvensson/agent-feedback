import type {
  LineSpan,
  ThreadId,
} from "@agent-feedback/protocol";
import type {
  DraftAnchorInput,
  ViewerDescriptor,
  ViewerFactory,
  ViewerInstance,
  ViewerProps,
} from "@agent-feedback/protocol";
import {
  extendLineSelection,
  extractSelectorLineSpan,
  extractTextQuote,
  formatLineSpan,
  lineInSpan,
  lineRangeFromDrag,
} from "../../core/selection.js";
import { inferCodeLang, tokenizeCodeLines } from "../../core/tokenizer.js";
import { createIcon } from "../../icons.js";
import { clearChildren, el, focusNoScroll } from "../../ui/dom.js";
import { statusSlug } from "../../ui/format.js";
import { copyTextToClipboard, openContextMenu } from "../../ui/popover.js";
import {
  getEffectiveSelector,
  highestPriorityStatus,
  renderCommentComposer,
  renderInlineThreadCard,
} from "../inline-widgets.js";

function getTextContentValue(props: ViewerProps): {
  path: string;
  sha256: string;
  text: string;
} {
  if (props.content.kind === "text") {
    return {
      path: props.content.path,
      sha256: props.content.sha256,
      text: props.content.content,
    };
  }
  return {
    path:
      props.target.kind === "workspace_file" ? props.target.path : "artifact",
    sha256: "",
    text: "",
  };
}

function splitLinesPreservingCount(source: string): string[] {
  if (source.length === 0) return [];
  const normalized = source.replace(/\r\n/g, "\n");
  return normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");
}

function getUtf16OffsetWithinCell(
  cell: HTMLElement,
  targetNode: Node,
  targetOffset: number
): number | null {
  if (!cell.contains(targetNode)) return null;
  let offset = 0;
  const walk = (node: Node): boolean => {
    if (node === targetNode) {
      if (node.nodeType === 3) {
        offset += Math.min(targetOffset, (node.textContent ?? "").length);
      } else {
        for (let i = 0; i < Math.min(targetOffset, node.childNodes.length); i++) {
          offset += (node.childNodes[i]?.textContent ?? "").length;
        }
      }
      return true;
    }
    if (node.nodeType === 3) {
      offset += (node.textContent ?? "").length;
      return false;
    }
    for (let i = 0; i < node.childNodes.length; i++) {
      if (walk(node.childNodes[i]!)) return true;
    }
    return false;
  };
  return walk(cell) ? offset : null;
}

function extractSelectionLineSpanFromTable(
  tbody: HTMLElement,
  lines: readonly string[]
): LineSpan | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!tbody.contains(range.startContainer) || !tbody.contains(range.endContainer)) {
    return null;
  }

  const startEl =
    range.startContainer instanceof HTMLElement
      ? range.startContainer
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer instanceof HTMLElement
      ? range.endContainer
      : range.endContainer.parentElement;

  const startRow = startEl?.closest("tr[data-line]") as HTMLElement | null;
  const endRow = endEl?.closest("tr[data-line]") as HTMLElement | null;
  if (!startRow || !endRow) return null;

  const startLine = Number.parseInt(startRow.dataset.line ?? "", 10);
  const endLine = Number.parseInt(endRow.dataset.line ?? "", 10);
  if (Number.isNaN(startLine) || Number.isNaN(endLine)) return null;

  const startCell = startRow.querySelector(".af-code-cell") as HTMLElement | null;
  const endCell = endRow.querySelector(".af-code-cell") as HTMLElement | null;

  const rawStartCol = startCell
    ? getUtf16OffsetWithinCell(startCell, range.startContainer, range.startOffset)
    : null;
  const rawEndCol = endCell
    ? getUtf16OffsetWithinCell(endCell, range.endContainer, range.endOffset)
    : null;

  const sLineLen = lines[startLine - 1]?.length ?? 0;
  const eLineLen = lines[endLine - 1]?.length ?? 0;
  const start_col =
    rawStartCol !== null ? Math.max(0, Math.min(sLineLen, rawStartCol)) : undefined;
  const end_col =
    rawEndCol !== null ? Math.max(0, Math.min(eLineLen, rawEndCol)) : undefined;

  if (startLine <= endLine) {
    return {
      start_line: startLine,
      end_line: endLine,
      start_col,
      end_col,
    };
  }
  return {
    start_line: endLine,
    end_line: startLine,
  };
}

export const codeViewerFactory: ViewerFactory = {
  mount(container: HTMLElement, initialProps: ViewerProps): ViewerInstance {
    let props = initialProps;
    let renderedSha = "";
    let renderedPath = "";
    let lines: string[] = [];

    let anchorLine: number | null = null;
    let selectedSpan: LineSpan | null = null;
    let isDragging = false;
    let dragStartLine: number | null = null;

    let activeDraft: DraftAnchorInput | null = null;
    let activeDraftEndLine: number | "whole" | null = null;
    let draftBody = "";

    const expandedThreadIds = new Set<ThreadId>();
    const replyDrafts = new Map<ThreadId, string>();
    let lastSelectedThreadId: ThreadId | null = initialProps.selectedThreadId;

    const root = el("div", { className: "af-viewer-shell af-code-viewer" });
    const subBar = el("div", { className: "af-viewer-subbar" });
    const scrollHost = el("div", { className: "af-code-scroll" });
    const wholeSlot = el("div", { className: "af-whole-slot" });
    const table = el("table", { className: "af-code-table" });
    const tbody = el("tbody", {});
    table.appendChild(tbody);
    scrollHost.appendChild(wholeSlot);
    scrollHost.appendChild(table);
    root.appendChild(subBar);
    root.appendChild(scrollHost);

    clearChildren(container);
    container.appendChild(root);

    const lineRows = new Map<number, HTMLTableRowElement>();
    const inlineRows: HTMLTableRowElement[] = [];

    function renderSubBar(): void {
      const info = getTextContentValue(props);
      const lang = inferCodeLang(info.path);
      clearChildren(subBar);
      subBar.appendChild(
        el(
          "div",
          { className: "af-viewer-subbar-left" },
          el("span", { className: "af-viewer-path af-mono" }, info.path),
          el("span", { className: "af-lang-badge" }, lang.toUpperCase()),
          el("span", { className: "af-line-count-pill" }, `${lines.length} lines`),
          !props.readonly
            ? el(
                "button",
                {
                  type: "button",
                  className: "af-btn af-btn-ghost af-btn-xs",
                  onClick: () => startWholeFileDraft(),
                },
                createIcon("messageSquare", 12),
                "File comment"
              )
            : null
        )
      );
    }

    function buildDraftForSpan(span: LineSpan): DraftAnchorInput {
      const info = getTextContentValue(props);
      const quote = extractTextQuote(info.text, span);
      return {
        target: props.target,
        selector: {
          kind: "text_range",
          lines: span,
          quote,
        },
      };
    }

    function openDraftForSpan(span: LineSpan): void {
      if (props.readonly) return;
      selectedSpan = span;
      const draft = buildDraftForSpan(span);
      activeDraft = draft;
      activeDraftEndLine = span.end_line;
      props.callbacks.onStartDraftAnchor(draft);
      syncDecorationsAndInlineRows();
    }

    function startWholeFileDraft(): void {
      if (props.readonly) return;
      selectedSpan = null;
      const draft: DraftAnchorInput = {
        target: props.target,
        selector: { kind: "whole_artifact" },
      };
      activeDraft = draft;
      activeDraftEndLine = "whole";
      props.callbacks.onStartDraftAnchor(draft);
      syncDecorationsAndInlineRows();
    }

    function clearDraft(): void {
      activeDraft = null;
      activeDraftEndLine = null;
      draftBody = "";
      syncDecorationsAndInlineRows();
    }

    function renderCodeRows(): void {
      const info = getTextContentValue(props);
      const lang = inferCodeLang(info.path);
      lines = splitLinesPreservingCount(info.text);
      const tokenized = tokenizeCodeLines(lines, lang);

      clearChildren(tbody);
      lineRows.clear();

      const frag = document.createDocumentFragment();
      for (let i = 0; i < lines.length; i++) {
        const lineNum = i + 1;
        const tokens = tokenized[i] ?? [];

        const plusBtn = el(
          "button",
          {
            type: "button",
            className: "af-gutter-plus",
            title: `Add comment on line ${lineNum} (Shift+click for range)`,
            "aria-label": `Add comment on line ${lineNum}`,
            onClick: (e: MouseEvent) => {
              e.stopPropagation();
              const sel = extendLineSelection(anchorLine, lineNum, e.shiftKey);
              anchorLine = sel.anchorLine;
              openDraftForSpan(sel.span);
            },
          },
          createIcon("plus", 12)
        );

        const dotEl = el("span", { className: "af-gutter-dot" });
        const numSpan = el("span", { className: "af-line-num" }, String(lineNum));

        const gutterTd = el(
          "td",
          {
            className: "af-code-gutter",
            onMouseDown: (e: MouseEvent) => {
              if (e.button !== 0 || props.readonly) return;
              if ((e.target as HTMLElement).closest(".af-gutter-plus")) return;
              e.preventDefault();
              if (e.shiftKey && anchorLine !== null) {
                const sel = extendLineSelection(anchorLine, lineNum, true);
                selectedSpan = sel.span;
                openDraftForSpan(sel.span);
              } else {
                isDragging = true;
                dragStartLine = lineNum;
                anchorLine = lineNum;
                selectedSpan = { start_line: lineNum, end_line: lineNum };
                syncSelectionClasses();
              }
            },
            onMouseEnter: () => {
              if (!isDragging || dragStartLine === null) return;
              selectedSpan = lineRangeFromDrag(dragStartLine, lineNum);
              syncSelectionClasses();
            },
          },
          plusBtn,
          dotEl,
          numSpan
        );

        const codeTd = el("td", { className: "af-code-cell" });
        if (tokens.length === 0) {
          codeTd.appendChild(document.createTextNode("\n"));
        } else {
          for (const tok of tokens) {
            if (tok.kind === "plain") {
              codeTd.appendChild(document.createTextNode(tok.text));
            } else {
              codeTd.appendChild(
                el("span", { className: `af-tok-${tok.kind}` }, tok.text)
              );
            }
          }
        }

        const tr = el(
          "tr",
          {
            className: "af-code-row",
            dataset: { line: String(lineNum) },
            onContextMenu: (e: MouseEvent) => {
              if (props.readonly) return;
              e.preventDefault();
              const sel =
                typeof window !== "undefined" ? window.getSelection() : null;
              const rawSelected = sel && !sel.isCollapsed ? sel.toString() : "";
              const textSel =
                rawSelected.trim().length > 0
                  ? extractSelectionLineSpanFromTable(tbody, lines)
                  : null;
              const hasSelectedText =
                rawSelected.trim().length > 0 &&
                sel !== null &&
                sel.rangeCount > 0 &&
                tbody.contains(sel.getRangeAt(0).commonAncestorContainer);

              if (textSel || hasSelectedText) {
                const span: LineSpan =
                  textSel ?? { start_line: lineNum, end_line: lineNum };
                openContextMenu(e.clientX, e.clientY, [
                  {
                    label: "Add Feedback Comment",
                    onSelect: () => {
                      anchorLine = span.start_line;
                      openDraftForSpan(span);
                    },
                  },
                  {
                    label: "Copy",
                    onSelect: () => {
                      void copyTextToClipboard(rawSelected);
                    },
                  },
                ]);
                return;
              }

              const span: LineSpan =
                selectedSpan && lineInSpan(lineNum, selectedSpan)
                  ? selectedSpan
                  : { start_line: lineNum, end_line: lineNum };
              openContextMenu(e.clientX, e.clientY, [
                {
                  label: "Add Feedback Comment Here",
                  onSelect: () => {
                    anchorLine = span.start_line;
                    openDraftForSpan(span);
                  },
                },
              ]);
            },
          },
          gutterTd,
          codeTd
        );
        lineRows.set(lineNum, tr);
        frag.appendChild(tr);
      }
      tbody.appendChild(frag);
      renderedSha = info.sha256;
      renderedPath = info.path;
    }

    function syncSelectionClasses(): void {
      for (const [lineNum, tr] of lineRows.entries()) {
        const isSel = selectedSpan !== null && lineInSpan(lineNum, selectedSpan);
        tr.classList.toggle("af-line-selected", isSel);
      }
    }

    function syncDecorationsAndInlineRows(): void {
      const prevScrollTop = scrollHost.scrollTop;
      const prevScrollLeft = scrollHost.scrollLeft;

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

      const threadsByLine = new Map<number, typeof props.threads[number][]>();
      const threadsByEndLine = new Map<number, typeof props.threads[number][]>();
      const wholeThreads: typeof props.threads[number][] = [];

      for (const detail of props.threads) {
        const selector = getEffectiveSelector(detail);
        if (selector.kind === "whole_artifact") {
          wholeThreads.push(detail);
          continue;
        }
        const span = extractSelectorLineSpan(selector);
        if (!span) {
          wholeThreads.push(detail);
          continue;
        }
        const clampedStart = Math.max(
          1,
          Math.min(lines.length || 1, span.start_line)
        );
        const clampedEnd = Math.max(
          clampedStart,
          Math.min(lines.length || clampedStart, span.end_line)
        );
        for (let ln = clampedStart; ln <= clampedEnd; ln++) {
          const list = threadsByLine.get(ln);
          if (list) list.push(detail);
          else threadsByLine.set(ln, [detail]);
        }
        const endList = threadsByEndLine.get(clampedEnd);
        if (endList) endList.push(detail);
        else threadsByEndLine.set(clampedEnd, [detail]);
      }

      if (wholeThreads.length > 0 || activeDraftEndLine === "whole") {
        for (const detail of wholeThreads) {
          const isSelected = props.selectedThreadId === detail.item.id;
          const expanded =
            isSelected || expandedThreadIds.has(detail.item.id);
          wholeSlot.appendChild(
            renderInlineThreadCard({
              detail,
              anchorLabel: "File",
              expanded,
              selected: isSelected,
              readonly: props.readonly,
              initialReplyText: replyDrafts.get(detail.item.id) ?? "",
              onReplyTextChange: (text) =>
                replyDrafts.set(detail.item.id, text),
              onToggleExpand: (id) => {
                if (expandedThreadIds.has(id)) expandedThreadIds.delete(id);
                else expandedThreadIds.add(id);
                syncDecorationsAndInlineRows();
              },
              callbacks: props.callbacks,
            })
          );
        }
        if (activeDraftEndLine === "whole" && activeDraft) {
          wholeSlot.appendChild(
            renderCommentComposer({
              anchorLabel: "File",
              draft: activeDraft,
              initialBody: draftBody,
              onBodyChange: (b) => {
                draftBody = b;
              },
              onCancel: clearDraft,
              callbacks: props.callbacks,
            })
          );
        }
      }

      for (const [lineNum, tr] of lineRows.entries()) {
        const lineThreads = threadsByLine.get(lineNum) ?? [];
        const topStatus = highestPriorityStatus(lineThreads);
        const isSel = selectedSpan !== null && lineInSpan(lineNum, selectedSpan);
        const hasSelectedThread = lineThreads.some(
          (t) => t.item.id === props.selectedThreadId
        );

        tr.classList.toggle("af-line-selected", isSel);
        tr.classList.toggle("af-line-active-thread", hasSelectedThread);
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

        const endThreads = threadsByEndLine.get(lineNum) ?? [];
        const hasDraftHere =
          activeDraftEndLine === lineNum && activeDraft !== null;
        if (endThreads.length > 0 || hasDraftHere) {
          const stack = el("div", { className: "af-inline-stack" });
          for (const detail of endThreads) {
            const selector = getEffectiveSelector(detail);
            const span = extractSelectorLineSpan(selector);
            const anchorLbl = span ? formatLineSpan(span) : undefined;
            const isSelected = props.selectedThreadId === detail.item.id;
            const expanded =
              isSelected || expandedThreadIds.has(detail.item.id);
            stack.appendChild(
              renderInlineThreadCard({
                detail,
                anchorLabel: anchorLbl,
                expanded,
                selected: isSelected,
                readonly: props.readonly,
                initialReplyText: replyDrafts.get(detail.item.id) ?? "",
                onReplyTextChange: (text) =>
                  replyDrafts.set(detail.item.id, text),
                onToggleExpand: (id) => {
                  if (expandedThreadIds.has(id)) expandedThreadIds.delete(id);
                  else expandedThreadIds.add(id);
                  syncDecorationsAndInlineRows();
                },
                callbacks: props.callbacks,
              })
            );
          }

          if (hasDraftHere && activeDraft) {
            const span =
              activeDraft.selector.kind === "text_range"
                ? activeDraft.selector.lines
                : null;
            stack.appendChild(
              renderCommentComposer({
                anchorLabel: span ? formatLineSpan(span) : `L${lineNum}`,
                draft: activeDraft,
                initialBody: draftBody,
                onBodyChange: (b) => {
                  draftBody = b;
                },
                onCancel: clearDraft,
                callbacks: props.callbacks,
              })
            );
          }

          const inlineTr = el(
            "tr",
            { className: "af-inline-row" },
            el("td", { colspan: "2", className: "af-inline-cell" }, stack)
          );
          tr.after(inlineTr);
          inlineRows.push(inlineTr);
        }
      }

      scrollHost.scrollTop = prevScrollTop;
      scrollHost.scrollLeft = prevScrollLeft;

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

    const onWindowMouseUp = () => {
      if (!isDragging) return;
      isDragging = false;
      dragStartLine = null;
      if (selectedSpan) {
        openDraftForSpan(selectedSpan);
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("mouseup", onWindowMouseUp);
    }

    const onComposerSubmit = () => {
      activeDraft = null;
      activeDraftEndLine = null;
      draftBody = "";
      selectedSpan = null;
    };
    root.addEventListener("af-submit-draft", onComposerSubmit);
    root.addEventListener("af-clear-inline-draft", clearDraft);

    renderCodeRows();
    renderSubBar();
    if (initialProps.selectedThreadId) {
      expandedThreadIds.add(initialProps.selectedThreadId);
    }
    syncDecorationsAndInlineRows();

    return {
      update(nextProps: ViewerProps): void {
        const prevInfo = getTextContentValue(props);
        const nextInfo = getTextContentValue(nextProps);
        const prevThreadCount = props.threads.length;
        props = nextProps;

        if (
          activeDraft &&
          nextProps.selectedThreadId &&
          nextProps.selectedThreadId !== lastSelectedThreadId &&
          nextProps.threads.length > prevThreadCount
        ) {
          activeDraft = null;
          activeDraftEndLine = null;
          draftBody = "";
          selectedSpan = null;
        }
        lastSelectedThreadId = nextProps.selectedThreadId;
        if (nextProps.selectedThreadId) {
          expandedThreadIds.add(nextProps.selectedThreadId);
        }

        const contentChanged =
          nextInfo.sha256 !== renderedSha ||
          nextInfo.path !== renderedPath ||
          nextInfo.text !== prevInfo.text;

        const prevTop = scrollHost.scrollTop;
        const prevLeft = scrollHost.scrollLeft;

        if (contentChanged) {
          if (nextInfo.path !== renderedPath) {
            activeDraft = null;
            activeDraftEndLine = null;
            draftBody = "";
            selectedSpan = null;
            anchorLine = null;
          }
          renderCodeRows();
        }
        renderSubBar();
        syncDecorationsAndInlineRows();
        if (nextInfo.path === prevInfo.path) {
          scrollHost.scrollTop = prevTop;
          scrollHost.scrollLeft = prevLeft;
        }
      },

      scrollToLine(line: number): void {
        const row = lineRows.get(line);
        if (row && typeof row.scrollIntoView === "function") {
          row.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      },

      scrollToThread(id: ThreadId): void {
        expandedThreadIds.add(id);
        syncDecorationsAndInlineRows();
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
        clearChildren(container);
      },
    };
  },
};

export const codeViewerDescriptor: ViewerDescriptor = {
  id: "code",
  displayName: "Code & Text Viewer",
  priority: 20,
  supports(target) {
    if (target.kind === "git_diff_entry") return false;
    return (
      target.media_type === "text" ||
      target.media_type === "markdown" ||
      target.media_type === "svg"
    );
  },
  async load() {
    return codeViewerFactory;
  },
};
