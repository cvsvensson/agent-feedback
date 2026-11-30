import type {
  FeedbackDetail,
  LineSpan,
  Severity,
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
import { clearChildren, el } from "../../ui/dom.js";
import { statusSlug } from "../../ui/format.js";
import {
  getEffectiveSelector,
  highestPriorityStatus,
  renderInlineComposer,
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
    let draftSeverity: Severity | null = null;

    const expandedThreadIds = new Set<ThreadId>();
    const replyDrafts = new Map<ThreadId, string>();
    let lastSelectedThreadId: ThreadId | null = initialProps.selectedThreadId;

    const root = el("div", { className: "af-viewer-shell af-code-viewer" });
    const toolbar = el("div", { className: "af-viewer-toolbar" });
    const scrollHost = el("div", { className: "af-code-scroll" });
    const wholeSlot = el("div", { className: "af-whole-slot" });
    const table = el("table", { className: "af-code-table" });
    const tbody = el("tbody", {});
    table.appendChild(tbody);
    scrollHost.appendChild(wholeSlot);
    scrollHost.appendChild(table);
    root.appendChild(toolbar);
    root.appendChild(scrollHost);

    clearChildren(container);
    container.appendChild(root);

    const lineRows = new Map<number, HTMLTableRowElement>();
    const inlineRows: HTMLTableRowElement[] = [];

    function renderToolbar(): void {
      const info = getTextContentValue(props);
      const lang = inferCodeLang(info.path);
      clearChildren(toolbar);
      toolbar.appendChild(
        el(
          "div",
          { className: "af-viewer-toolbar-left" },
          el("span", { className: "af-viewer-path af-mono" }, info.path),
          el("span", { className: "af-lang-badge" }, lang.toUpperCase()),
          el(
            "span",
            { className: "af-line-count-pill" },
            `${lines.length} lines`
          ),
          props.threads.length > 0
            ? el(
                "span",
                { className: "af-thread-count-pill" },
                `${props.threads.length} thread${props.threads.length === 1 ? "" : "s"}`
              )
            : null
        )
      );

      if (!props.readonly) {
        toolbar.appendChild(
          el(
            "button",
            {
              type: "button",
              className: "af-btn af-btn-secondary af-btn-sm",
              onClick: () => startWholeFileDraft(),
            },
            createIcon("messageSquare", 13),
            "Comment on Whole File"
          )
        );
      }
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
      draftSeverity = null;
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
            title: `Comment on line ${lineNum} (Shift+click for range)`,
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

      // Capture active focus inside inline composer or reply box before reconciling
      const activeEl = document.activeElement;
      const activeDraftFocused = Boolean(
        activeEl && activeEl.classList.contains("af-inline-textarea")
      );
      const activeReplyThreadId =
        activeEl && activeEl.classList.contains("af-inline-reply-input")
          ? (activeEl.closest("[data-thread-id]") as HTMLElement | null)?.dataset
              .threadId ?? null
          : null;

      // Remove previous inline rows
      for (const row of inlineRows) {
        row.remove();
      }
      inlineRows.length = 0;
      clearChildren(wholeSlot);

      // Index threads per line and per end_line
      const threadsByLine = new Map<number, FeedbackDetail[]>();
      const threadsByEndLine = new Map<number, FeedbackDetail[]>();
      const wholeThreads: FeedbackDetail[] = [];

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
        const clampedStart = Math.max(1, Math.min(lines.length || 1, span.start_line));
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

      // Render whole-file threads & whole-file draft
      if (wholeThreads.length > 0 || activeDraftEndLine === "whole") {
        for (const detail of wholeThreads) {
          const isSelected = props.selectedThreadId === detail.item.id;
          const expanded =
            isSelected || expandedThreadIds.has(detail.item.id);
          wholeSlot.appendChild(
            renderInlineThreadCard({
              detail,
              anchorLabel: "Whole File",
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
            renderInlineComposer({
              anchorLabel: "Whole File",
              draft: activeDraft,
              initialBody: draftBody,
              initialSeverity: draftSeverity,
              onBodyChange: (b) => {
                draftBody = b;
              },
              onSeverityChange: (s) => {
                draftSeverity = s;
              },
              onCancel: clearDraft,
              callbacks: props.callbacks,
            })
          );
        }
      }

      // Update per-line classes & insert inline rows below anchored lines
      for (const [lineNum, tr] of lineRows.entries()) {
        const lineThreads = threadsByLine.get(lineNum) ?? [];
        const topStatus = highestPriorityStatus(lineThreads);
        const isSel = selectedSpan !== null && lineInSpan(lineNum, selectedSpan);
        const hasSelectedThread = lineThreads.some(
          (t) => t.item.id === props.selectedThreadId
        );

        tr.classList.toggle("af-line-selected", isSel);
        tr.classList.toggle("af-line-active-thread", hasSelectedThread);
        tr.classList.remove(
          "af-line-open",
          "af-line-clarification",
          "af-line-addressed",
          "af-line-resolved"
        );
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
        const hasDraftHere = activeDraftEndLine === lineNum && activeDraft !== null;
        if (endThreads.length > 0 || hasDraftHere) {
          const stack = el("div", { className: "af-inline-stack" });
          for (const detail of endThreads) {
            const selector = getEffectiveSelector(detail);
            const span = extractSelectorLineSpan(selector);
            const anchorLbl = span ? formatLineSpan(span) : "Thread";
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
              renderInlineComposer({
                anchorLabel: span ? formatLineSpan(span) : `L${lineNum}`,
                draft: activeDraft,
                initialBody: draftBody,
                initialSeverity: draftSeverity,
                onBodyChange: (b) => {
                  draftBody = b;
                },
                onSeverityChange: (s) => {
                  draftSeverity = s;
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
        ta?.focus();
      } else if (activeReplyThreadId) {
        const ta = scrollHost.querySelector(
          `[data-thread-id="${activeReplyThreadId}"] .af-inline-reply-input`
        ) as HTMLTextAreaElement | null;
        ta?.focus();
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
      // Clear local draft state when a thread is newly selected or created
      activeDraft = null;
      activeDraftEndLine = null;
      draftBody = "";
      draftSeverity = null;
      selectedSpan = null;
    };
    root.addEventListener("af-submit-draft", onComposerSubmit);
    root.addEventListener("af-clear-inline-draft", clearDraft);

    // Initial render
    renderCodeRows();
    renderToolbar();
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

        // If a brand-new thread was created while draft was open, close inline draft
        if (
          activeDraft &&
          nextProps.selectedThreadId &&
          nextProps.selectedThreadId !== lastSelectedThreadId &&
          nextProps.threads.length > prevThreadCount
        ) {
          activeDraft = null;
          activeDraftEndLine = null;
          draftBody = "";
          draftSeverity = null;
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
            draftSeverity = null;
            selectedSpan = null;
            anchorLine = null;
          }
          renderCodeRows();
        }
        renderToolbar();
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
