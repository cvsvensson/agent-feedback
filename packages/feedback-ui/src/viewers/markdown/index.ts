import type {
  FeedbackDetail,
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
  type InlineToken,
  isSafeMarkdownUrl,
  parseMarkdownBlocks,
  type ParsedMarkdownBlock,
  type ParsedMarkdownDoc,
} from "../../core/markdown.js";
import {
  extractSelectorLineSpan,
  extractTextQuote,
  formatLineSpan,
  lineSpanOverlaps,
} from "../../core/selection.js";
import { tokenizeCodeLines } from "../../core/tokenizer.js";
import { createIcon } from "../../icons.js";
import { clearChildren, el } from "../../ui/dom.js";
import { statusSlug } from "../../ui/format.js";
import { openContextMenu } from "../../ui/popover.js";
import { codeViewerFactory } from "../code/index.js";
import {
  getEffectiveSelector,
  highestPriorityStatus,
  renderCommentComposer,
  renderInlineThreadCard,
} from "../inline-widgets.js";

function renderInlineDom(tokens: readonly InlineToken[]): DocumentFragment {
  const frag = document.createDocumentFragment();
  for (const tok of tokens) {
    switch (tok.kind) {
      case "text":
        frag.appendChild(document.createTextNode(tok.text));
        break;
      case "code":
        frag.appendChild(
          el("code", { className: "af-md-inline-code" }, tok.text)
        );
        break;
      case "strong":
        frag.appendChild(el("strong", {}, renderInlineDom(tok.children)));
        break;
      case "em":
        frag.appendChild(el("em", {}, renderInlineDom(tok.children)));
        break;
      case "del":
        frag.appendChild(el("del", {}, renderInlineDom(tok.children)));
        break;
      case "math":
        frag.appendChild(
          el("span", { className: "af-md-math-inline af-mono" }, tok.tex)
        );
        break;
      case "link":
        if (isSafeMarkdownUrl(tok.href)) {
          frag.appendChild(
            el(
              "a",
              {
                className: "af-md-link",
                href: tok.href,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              renderInlineDom(tok.label)
            )
          );
        } else {
          frag.appendChild(renderInlineDom(tok.label));
        }
        break;
      case "image":
        if (isSafeMarkdownUrl(tok.src)) {
          frag.appendChild(
            el("img", {
              className: "af-md-img",
              src: tok.src,
              alt: tok.alt,
            })
          );
        } else {
          frag.appendChild(document.createTextNode(tok.alt));
        }
        break;
    }
  }
  return frag;
}

function getMarkdownContent(props: ViewerProps): {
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
      props.target.kind === "workspace_file" ? props.target.path : "document.md",
    sha256: "",
    text: "",
  };
}

function buildQuoteForSelection(
  sourceText: string,
  selectedText: string,
  startLine: number,
  endLine: number
) {
  const lineQuote = extractTextQuote(sourceText, {
    start_line: startLine,
    end_line: endLine,
  });
  const idx = lineQuote.exact.indexOf(selectedText);
  if (idx >= 0) {
    const before = lineQuote.exact.slice(0, idx);
    const after = lineQuote.exact.slice(idx + selectedText.length);
    return {
      exact: selectedText,
      prefix: (lineQuote.prefix + before).slice(-150),
      suffix: (after + lineQuote.suffix).slice(0, 150),
    };
  }
  return {
    exact: selectedText,
    prefix: lineQuote.prefix,
    suffix: lineQuote.suffix,
  };
}

export const markdownViewerFactory: ViewerFactory = {
  mount(container: HTMLElement, initialProps: ViewerProps): ViewerInstance {
    let props = initialProps;
    let viewMode: "preview" | "raw" =
      initialProps.viewMode === "raw" ? "raw" : "preview";
    let rawInstance: ViewerInstance | null = null;

    let parsedDoc: ParsedMarkdownDoc = { blocks: [], headings: [], lineCount: 0 };
    let cachedSha = "";
    let cachedPath = "";

    let activeDraft: DraftAnchorInput | null = null;
    let activeDraftTargetOrdinal: number | "whole" | null = null;
    let draftBody = "";

    const expandedThreadIds = new Set<ThreadId>();
    const replyDrafts = new Map<ThreadId, string>();
    let lastSelectedThreadId: ThreadId | null = initialProps.selectedThreadId;

    let pendingSelection: {
      startBlock: ParsedMarkdownBlock;
      endBlock: ParsedMarkdownBlock;
      selectedText: string;
    } | null = null;

    const root = el("div", { className: "af-viewer-shell af-md-viewer" });
    const subBar = el("div", { className: "af-viewer-subbar" });
    const stage = el("div", { className: "af-md-stage" });
    const selectionActionBar = el("div", {
      className: "af-md-selection-pill hidden",
    });

    root.appendChild(subBar);
    root.appendChild(stage);
    root.appendChild(selectionActionBar);

    clearChildren(container);
    container.appendChild(root);

    const blockNodes = new Map<number, HTMLElement>();

    function ensureParsedDoc(): void {
      const info = getMarkdownContent(props);
      if (info.sha256 !== cachedSha || info.path !== cachedPath) {
        parsedDoc = parseMarkdownBlocks(info.text);
        cachedSha = info.sha256;
        cachedPath = info.path;
      }
    }

    function setMode(nextMode: "preview" | "raw"): void {
      if (viewMode === nextMode) return;
      viewMode = nextMode;
      root.dispatchEvent(
        new CustomEvent("af-view-mode-change", {
          detail: { path: getMarkdownContent(props).path, mode: nextMode },
          bubbles: true,
        })
      );
      renderModeContent();
      renderSubBar();
    }

    function renderSubBar(): void {
      const info = getMarkdownContent(props);
      ensureParsedDoc();
      clearChildren(subBar);

      const modeToggle = el(
        "div",
        { className: "af-segmented" },
        el(
          "button",
          {
            type: "button",
            className: `af-seg-btn ${viewMode === "preview" ? "is-active" : ""}`,
            onClick: () => setMode("preview"),
          },
          createIcon("eye", 12),
          "Preview"
        ),
        el(
          "button",
          {
            type: "button",
            className: `af-seg-btn ${viewMode === "raw" ? "is-active" : ""}`,
            onClick: () => setMode("raw"),
          },
          createIcon("code", 12),
          "Raw"
        )
      );

      let outlineSelect: HTMLSelectElement | null = null;
      if (viewMode === "preview" && parsedDoc.headings.length > 0) {
        outlineSelect = el(
          "select",
          {
            className: "af-select af-select-sm af-md-outline-select",
            "aria-label": "Jump to heading",
            onChange: (e: Event) => {
              const val = (e.target as HTMLSelectElement).value;
              if (!val) return;
              const ord = Number.parseInt(val, 10);
              const blockEl = blockNodes.get(ord);
              if (blockEl && typeof blockEl.scrollIntoView === "function") {
                blockEl.scrollIntoView({ block: "start", behavior: "smooth" });
              }
              (e.target as HTMLSelectElement).value = "";
            },
          },
          el("option", { value: "" }, `Outline (${parsedDoc.headings.length})`),
          ...parsedDoc.headings.map((h) =>
            el(
              "option",
              { value: String(h.blockOrdinal) },
              `${"\u00A0".repeat((h.level - 1) * 2)}${h.text}`
            )
          )
        ) as HTMLSelectElement;
      }

      subBar.appendChild(
        el(
          "div",
          { className: "af-viewer-subbar-left" },
          el("span", { className: "af-viewer-path af-mono" }, info.path),
          modeToggle,
          outlineSelect,
          !props.readonly && viewMode === "preview"
            ? el(
                "button",
                {
                  type: "button",
                  className: "af-btn af-btn-ghost af-btn-xs",
                  onClick: () => startWholeDocDraft(),
                },
                createIcon("messageSquare", 12),
                "Document comment"
              )
            : null
        )
      );
    }

    function startWholeDocDraft(): void {
      if (props.readonly) return;
      const draft: DraftAnchorInput = {
        target: props.target,
        selector: { kind: "whole_artifact" },
      };
      activeDraft = draft;
      activeDraftTargetOrdinal = "whole";
      props.callbacks.onStartDraftAnchor(draft);
      renderPreviewBlocks();
    }

    function startBlockDraft(
      block: ParsedMarkdownBlock,
      customQuote?: { exact: string; prefix: string; suffix: string },
      customEndLine?: number
    ): void {
      if (props.readonly) return;
      const info = getMarkdownContent(props);
      const sourceLines: LineSpan = {
        start_line: block.startLine,
        end_line: customEndLine ?? block.endLine,
      };
      const quote =
        customQuote ?? extractTextQuote(info.text, sourceLines);

      const draft: DraftAnchorInput = {
        target: props.target,
        selector: {
          kind: "markdown_block",
          heading_path: block.headingPath,
          block_kind: block.blockKind,
          block_ordinal: block.blockOrdinal,
          quote,
          source_lines: sourceLines,
        },
      };

      activeDraft = draft;
      activeDraftTargetOrdinal = block.blockOrdinal;
      props.callbacks.onStartDraftAnchor(draft);
      hideSelectionPill();
      renderPreviewBlocks();
    }

    function clearDraft(): void {
      activeDraft = null;
      activeDraftTargetOrdinal = null;
      draftBody = "";
      renderPreviewBlocks();
    }

    function hideSelectionPill(): void {
      pendingSelection = null;
      selectionActionBar.classList.add("hidden");
      clearChildren(selectionActionBar);
    }

    function resolveThreadBlockOrdinal(detail: FeedbackDetail): number | "whole" {
      const sel = getEffectiveSelector(detail);
      if (sel.kind === "whole_artifact") {
        return "whole";
      }
      if (sel.kind === "markdown_block") {
        const byOrd = parsedDoc.blocks.find(
          (b) => b.blockOrdinal === sel.block_ordinal
        );
        if (byOrd) {
          if (
            !sel.source_lines ||
            lineSpanOverlaps(sel.source_lines, {
              start_line: byOrd.startLine,
              end_line: byOrd.endLine,
            })
          ) {
            return byOrd.blockOrdinal;
          }
        }
        if (sel.source_lines) {
          const matching = parsedDoc.blocks.filter((b) =>
            lineSpanOverlaps(sel.source_lines!, {
              start_line: b.startLine,
              end_line: b.endLine,
            })
          );
          if (matching.length > 0) {
            return matching[matching.length - 1]!.blockOrdinal;
          }
        }
        return byOrd ? byOrd.blockOrdinal : "whole";
      }

      // Sync `text_range` comments added in raw .md in VS Code onto rendered preview blocks!
      const span = extractSelectorLineSpan(sel);
      if (span) {
        const matching = parsedDoc.blocks.filter((b) =>
          lineSpanOverlaps(span, {
            start_line: b.startLine,
            end_line: b.endLine,
          })
        );
        if (matching.length > 0) {
          return matching[matching.length - 1]!.blockOrdinal;
        }
        // Fallback: closest preceding block if line sits in blank gap between blocks
        const preceding = [...parsedDoc.blocks]
          .reverse()
          .find((b) => b.endLine <= span.start_line);
        if (preceding) {
          return preceding.blockOrdinal;
        }
      }
      return "whole";
    }

    function renderBlockBody(block: ParsedMarkdownBlock): HTMLElement {
      switch (block.blockKind) {
        case "heading": {
          const tag = `h${block.level}` as
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6";
          return el(
            tag,
            { className: `af-md-h af-md-h${block.level}` },
            renderInlineDom(block.inline)
          );
        }
        case "paragraph":
          return el("p", { className: "af-md-p" }, renderInlineDom(block.inline));
        case "blockquote":
          return el(
            "blockquote",
            { className: "af-md-quote" },
            renderInlineDom(block.inline)
          );
        case "thematic_break":
          return el("hr", { className: "af-md-hr" });
        case "math_block":
          return el(
            "div",
            { className: "af-md-math-block af-mono" },
            el("span", { className: "af-md-math-label" }, "Math"),
            el("pre", { className: "af-md-math-tex" }, block.tex)
          );
        case "code_block": {
          const codeLines = block.code.split("\n");
          const tokenized = tokenizeCodeLines(codeLines, block.lang);
          const codeEl = el("code", { className: "af-md-code-lines" });
          tokenized.forEach((toks, idx) => {
            if (idx > 0) codeEl.appendChild(document.createTextNode("\n"));
            for (const tok of toks) {
              if (tok.kind === "plain") {
                codeEl.appendChild(document.createTextNode(tok.text));
              } else {
                codeEl.appendChild(
                  el("span", { className: `af-tok-${tok.kind}` }, tok.text)
                );
              }
            }
          });
          return el(
            "div",
            { className: "af-md-code-wrap" },
            block.lang
              ? el("div", { className: "af-md-code-lang af-mono" }, block.lang)
              : null,
            el("pre", { className: "af-md-pre" }, codeEl)
          );
        }
        case "table": {
          const theadRow = el(
            "tr",
            {},
            ...block.headers.map((cell, idx) =>
              el(
                "th",
                {
                  style: block.alignments[idx]
                    ? { textAlign: block.alignments[idx] }
                    : undefined,
                },
                renderInlineDom(cell)
              )
            )
          );
          const tbodyRows = block.rows.map((row) =>
            el(
              "tr",
              {},
              ...row.map((cell, idx) =>
                el(
                  "td",
                  {
                    style: block.alignments[idx]
                      ? { textAlign: block.alignments[idx] }
                      : undefined,
                  },
                  renderInlineDom(cell)
                )
              )
            )
          );
          return el(
            "div",
            { className: "af-md-table-wrap" },
            el(
              "table",
              { className: "af-md-table" },
              el("thead", {}, theadRow),
              el("tbody", {}, ...tbodyRows)
            )
          );
        }
        case "list_item":
          return el(
            "div",
            { className: "af-md-list-content" },
            block.checked !== null
              ? el("input", {
                  type: "checkbox",
                  className: "af-md-checkbox",
                  checked: block.checked,
                  disabled: true,
                })
              : null,
            el("span", {}, renderInlineDom(block.inline))
          );
      }
    }

    function renderPreviewBlocks(): void {
      if (viewMode !== "preview") return;
      ensureParsedDoc();

      const prevTop = stage.scrollTop;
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

      clearChildren(stage);
      stage.className = "af-md-stage af-md-preview-scroll";
      blockNodes.clear();

      const threadsByOrd = new Map<number, FeedbackDetail[]>();
      const wholeThreads: FeedbackDetail[] = [];

      for (const detail of props.threads) {
        const ord = resolveThreadBlockOrdinal(detail);
        if (ord === "whole") {
          wholeThreads.push(detail);
        } else {
          const list = threadsByOrd.get(ord);
          if (list) list.push(detail);
          else threadsByOrd.set(ord, [detail]);
        }
      }

      const containerEl = el("article", { className: "af-md-preview" });

      if (wholeThreads.length > 0 || activeDraftTargetOrdinal === "whole") {
        const wholeSlot = el("div", { className: "af-whole-slot" });
        for (const detail of wholeThreads) {
          const isSelected = props.selectedThreadId === detail.item.id;
          const expanded = isSelected || expandedThreadIds.has(detail.item.id);
          wholeSlot.appendChild(
            renderInlineThreadCard({
              detail,
              anchorLabel: "Document",
              expanded,
              selected: isSelected,
              readonly: props.readonly,
              initialReplyText: replyDrafts.get(detail.item.id) ?? "",
              onReplyTextChange: (t) => replyDrafts.set(detail.item.id, t),
              onToggleExpand: (id) => {
                if (expandedThreadIds.has(id)) expandedThreadIds.delete(id);
                else expandedThreadIds.add(id);
                renderPreviewBlocks();
              },
              callbacks: props.callbacks,
            })
          );
        }
        if (activeDraftTargetOrdinal === "whole" && activeDraft) {
          wholeSlot.appendChild(
            renderCommentComposer({
              anchorLabel: "Document",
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
        containerEl.appendChild(wholeSlot);
      }

      let idx = 0;
      while (idx < parsedDoc.blocks.length) {
        const block = parsedDoc.blocks[idx]!;
        if (block.blockKind === "list_item") {
          const isOrdered = block.ordered;
          const listEl = el(isOrdered ? "ol" : "ul", {
            className: "af-md-list",
            start:
              isOrdered && block.startNumber !== 1
                ? String(block.startNumber)
                : undefined,
          });
          while (
            idx < parsedDoc.blocks.length &&
            parsedDoc.blocks[idx]!.blockKind === "list_item" &&
            (
              parsedDoc.blocks[idx] as Extract<
                ParsedMarkdownBlock,
                { blockKind: "list_item" }
              >
            ).ordered === isOrdered
          ) {
            const itemBlock = parsedDoc.blocks[idx]!;
            listEl.appendChild(wrapBlockElement("li", itemBlock, threadsByOrd));
            idx += 1;
          }
          containerEl.appendChild(listEl);
        } else {
          containerEl.appendChild(wrapBlockElement("div", block, threadsByOrd));
          idx += 1;
        }
      }

      stage.appendChild(containerEl);
      stage.scrollTop = prevTop;

      if (activeDraftFocused) {
        const ta = stage.querySelector(
          ".af-inline-textarea"
        ) as HTMLTextAreaElement | null;
        ta?.focus();
      } else if (activeReplyThreadId) {
        const ta = stage.querySelector(
          `[data-thread-id="${activeReplyThreadId}"] .af-inline-reply-input`
        ) as HTMLTextAreaElement | null;
        ta?.focus();
      }
    }

    function wrapBlockElement<K extends "div" | "li">(
      tag: K,
      block: ParsedMarkdownBlock,
      threadsByOrd: Map<number, FeedbackDetail[]>
    ): HTMLElementTagNameMap[K] {
      const blockThreads = threadsByOrd.get(block.blockOrdinal) ?? [];
      const topStatus = highestPriorityStatus(blockThreads);
      const hasSelected = blockThreads.some(
        (t) => t.item.id === props.selectedThreadId
      );
      const lineBadgeText = formatLineSpan({
        start_line: block.startLine,
        end_line: block.endLine,
      });

      const classes = [
        "af-md-block",
        `af-md-kind-${block.blockKind}`,
        topStatus ? `af-md-block-${statusSlug(topStatus)}` : "",
        hasSelected ? "af-md-block-selected" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const gutter = el(
        "div",
        { className: "af-md-block-gutter" },
        !props.readonly
          ? el(
              "button",
              {
                type: "button",
                className: "af-gutter-plus",
                title: `Comment on ${block.blockKind} (${lineBadgeText})`,
                "aria-label": `Add comment on block at ${lineBadgeText}`,
                onClick: (e: Event) => {
                  e.stopPropagation();
                  startBlockDraft(block);
                },
              },
              createIcon("plus", 12)
            )
          : null,
        el("span", { className: "af-md-line-badge af-mono" }, lineBadgeText)
      );

      const inlineSlot = el("div", { className: "af-md-block-inline" });
      for (const detail of blockThreads) {
        const isSelected = props.selectedThreadId === detail.item.id;
        const expanded = isSelected || expandedThreadIds.has(detail.item.id);
        const sel = getEffectiveSelector(detail);
        const span = extractSelectorLineSpan(sel);
        const anchorLbl = span ? formatLineSpan(span) : lineBadgeText;
        inlineSlot.appendChild(
          renderInlineThreadCard({
            detail,
            anchorLabel: anchorLbl,
            expanded,
            selected: isSelected,
            readonly: props.readonly,
            initialReplyText: replyDrafts.get(detail.item.id) ?? "",
            onReplyTextChange: (t) => replyDrafts.set(detail.item.id, t),
            onToggleExpand: (id) => {
              if (expandedThreadIds.has(id)) expandedThreadIds.delete(id);
              else expandedThreadIds.add(id);
              renderPreviewBlocks();
            },
            callbacks: props.callbacks,
          })
        );
      }

      if (activeDraftTargetOrdinal === block.blockOrdinal && activeDraft) {
        inlineSlot.appendChild(
          renderCommentComposer({
            anchorLabel: `${block.blockKind} · ${lineBadgeText}`,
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

      const wrapper = el(
        tag,
        {
          className: classes,
          dataset: {
            sourceLine: String(block.startLine),
            sourceEndLine: String(block.endLine),
            blockOrdinal: String(block.blockOrdinal),
            blockKind: block.blockKind,
          },
          onContextMenu: (e: MouseEvent) => {
            if (props.readonly) return;
            e.preventDefault();
            e.stopPropagation();
            const selSnap = pendingSelection;
            openContextMenu(e.clientX, e.clientY, [
              {
                label: "Add Comment",
                onSelect: () => {
                  if (selSnap) {
                    const info = getMarkdownContent(props);
                    const quote = buildQuoteForSelection(
                      info.text,
                      selSnap.selectedText,
                      selSnap.startBlock.startLine,
                      selSnap.endBlock.endLine
                    );
                    startBlockDraft(
                      selSnap.startBlock,
                      quote,
                      selSnap.endBlock.endLine
                    );
                  } else {
                    startBlockDraft(block);
                  }
                },
              },
            ]);
          },
        },
        gutter,
        el("div", { className: "af-md-block-body" }, renderBlockBody(block)),
        inlineSlot.childNodes.length > 0 ? inlineSlot : null
      );

      blockNodes.set(block.blockOrdinal, wrapper);
      return wrapper;
    }

    function renderModeContent(): void {
      if (viewMode === "raw") {
        hideSelectionPill();
        clearChildren(stage);
        stage.className = "af-md-stage af-md-raw-host";
        rawInstance = codeViewerFactory.mount(stage, props);
      } else {
        if (rawInstance) {
          rawInstance.destroy();
          rawInstance = null;
        }
        renderPreviewBlocks();
      }
    }

    const onStageMouseUp = () => {
      if (
        viewMode !== "preview" ||
        props.readonly ||
        typeof window === "undefined"
      ) {
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        hideSelectionPill();
        return;
      }
      const selectedText = sel.toString().trim();
      if (!selectedText) {
        hideSelectionPill();
        return;
      }

      const anchorBlockEl = (
        sel.anchorNode instanceof HTMLElement
          ? sel.anchorNode
          : sel.anchorNode?.parentElement
      )?.closest("[data-block-ordinal]") as HTMLElement | null;
      const focusBlockEl = (
        sel.focusNode instanceof HTMLElement
          ? sel.focusNode
          : sel.focusNode?.parentElement
      )?.closest("[data-block-ordinal]") as HTMLElement | null;

      if (!anchorBlockEl || !focusBlockEl) {
        hideSelectionPill();
        return;
      }

      const ordA = Number.parseInt(anchorBlockEl.dataset.blockOrdinal ?? "", 10);
      const ordB = Number.parseInt(focusBlockEl.dataset.blockOrdinal ?? "", 10);
      if (Number.isNaN(ordA) || Number.isNaN(ordB)) return;

      const startOrd = Math.min(ordA, ordB);
      const endOrd = Math.max(ordA, ordB);
      const startBlock = parsedDoc.blocks.find((b) => b.blockOrdinal === startOrd);
      const endBlock = parsedDoc.blocks.find((b) => b.blockOrdinal === endOrd);
      if (!startBlock || !endBlock) return;

      pendingSelection = { startBlock, endBlock, selectedText };
      clearChildren(selectionActionBar);
      selectionActionBar.classList.remove("hidden");
      selectionActionBar.appendChild(
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-primary af-btn-sm",
            onMouseDown: (e: MouseEvent) => {
              e.preventDefault();
            },
            onClick: () => {
              if (!pendingSelection) return;
              const info = getMarkdownContent(props);
              const quote = buildQuoteForSelection(
                info.text,
                pendingSelection.selectedText,
                pendingSelection.startBlock.startLine,
                pendingSelection.endBlock.endLine
              );
              startBlockDraft(
                pendingSelection.startBlock,
                quote,
                pendingSelection.endBlock.endLine
              );
            },
          },
          createIcon("messageSquare", 13),
          `Add Comment (${formatLineSpan({
            start_line: startBlock.startLine,
            end_line: endBlock.endLine,
          })})`
        )
      );
    };

    stage.addEventListener("mouseup", onStageMouseUp);

    const onComposerSubmit = () => {
      activeDraft = null;
      activeDraftTargetOrdinal = null;
      draftBody = "";
    };
    root.addEventListener("af-submit-draft", onComposerSubmit);
    root.addEventListener("af-clear-inline-draft", clearDraft);

    if (initialProps.selectedThreadId) {
      expandedThreadIds.add(initialProps.selectedThreadId);
    }
    renderSubBar();
    renderModeContent();

    return {
      update(nextProps: ViewerProps): void {
        const prevInfo = getMarkdownContent(props);
        const nextInfo = getMarkdownContent(nextProps);
        const prevThreadCount = props.threads.length;
        props = nextProps;

        if (
          activeDraft &&
          nextProps.selectedThreadId &&
          nextProps.selectedThreadId !== lastSelectedThreadId &&
          nextProps.threads.length > prevThreadCount
        ) {
          activeDraft = null;
          activeDraftTargetOrdinal = null;
          draftBody = "";
        }
        lastSelectedThreadId = nextProps.selectedThreadId;
        if (nextProps.selectedThreadId) {
          expandedThreadIds.add(nextProps.selectedThreadId);
        }

        if (nextInfo.path !== prevInfo.path) {
          viewMode = nextProps.viewMode === "raw" ? "raw" : "preview";
          activeDraft = null;
          activeDraftTargetOrdinal = null;
          draftBody = "";
          hideSelectionPill();
        } else if (
          nextProps.viewMode &&
          (nextProps.viewMode === "preview" || nextProps.viewMode === "raw") &&
          nextProps.viewMode !== viewMode
        ) {
          viewMode = nextProps.viewMode;
        }

        renderSubBar();
        if (viewMode === "raw") {
          if (!rawInstance) {
            renderModeContent();
          } else {
            rawInstance.update(nextProps);
          }
        } else {
          if (rawInstance) {
            rawInstance.destroy();
            rawInstance = null;
          }
          renderPreviewBlocks();
        }
      },

      scrollToLine(line: number): void {
        if (viewMode === "raw" && rawInstance?.scrollToLine) {
          rawInstance.scrollToLine(line);
          return;
        }
        ensureParsedDoc();
        const block =
          parsedDoc.blocks.find(
            (b) => line >= b.startLine && line <= b.endLine
          ) ?? parsedDoc.blocks[0];
        if (block) {
          const node = blockNodes.get(block.blockOrdinal);
          if (node && typeof node.scrollIntoView === "function") {
            node.scrollIntoView({ block: "center", behavior: "smooth" });
          }
        }
      },

      scrollToThread(id: ThreadId): void {
        expandedThreadIds.add(id);
        if (viewMode === "raw" && rawInstance?.scrollToThread) {
          rawInstance.scrollToThread(id);
          return;
        }
        renderPreviewBlocks();
        const card = root.querySelector(
          `[data-thread-id="${id}"]`
        ) as HTMLElement | null;
        if (card && typeof card.scrollIntoView === "function") {
          card.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      },

      destroy(): void {
        stage.removeEventListener("mouseup", onStageMouseUp);
        root.removeEventListener("af-submit-draft", onComposerSubmit);
        root.removeEventListener("af-clear-inline-draft", clearDraft);
        if (rawInstance) {
          rawInstance.destroy();
          rawInstance = null;
        }
        clearChildren(container);
      },
    };
  },
};

export const markdownViewerDescriptor: ViewerDescriptor = {
  id: "markdown",
  displayName: "Markdown Viewer",
  priority: 10,
  supports(target) {
    return (
      target.kind !== "git_diff_entry" && target.media_type === "markdown"
    );
  },
  async load() {
    return markdownViewerFactory;
  },
};
