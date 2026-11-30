import type {
  AnchorSelector,
  FeedbackDetail,
  FeedbackStatus,
  Sha256Hex,
  ThreadId,
} from "@agent-feedback/protocol";
import type { DraftAnchorInput, ViewerCallbacks } from "@agent-feedback/protocol";
import { createIcon } from "../icons.js";
import { el } from "../ui/dom.js";
import {
  driftLabel,
  driftSlug,
  renderCommentEntry,
  renderSourceHintChip,
  renderStatusPill,
} from "../ui/format.js";

export interface ExtendedViewerCallbacks extends ViewerCallbacks {
  onSubmitDraft?(draft: DraftAnchorInput, body: string): Promise<void>;
  onCancelDraft?(): void;
  onOpenFilePath?(path: string): void;
}

export function highestPriorityStatus(
  threads: readonly FeedbackDetail[]
): FeedbackStatus | null {
  if (threads.length === 0) return null;
  return threads.some((t) => t.item.status === "open") ? "open" : "resolved";
}

export function getEffectiveSelector(detail: FeedbackDetail): AnchorSelector {
  return detail.resolution?.resolved_selector ?? detail.item.anchor.selector;
}

export interface CommentComposerOptions {
  anchorLabel?: string;
  draft: DraftAnchorInput;
  initialBody?: string;
  onBodyChange?: (body: string) => void;
  onCancel: () => void;
  callbacks: ViewerCallbacks;
  floating?: boolean;
  autoFocus?: boolean;
}

/**
 * Effortless minimal comment composer: single clean `<textarea>` + `Add Comment` & `Cancel`.
 * Zero severity dropdowns, zero tag inputs, zero author pickers.
 */
export function renderCommentComposer(
  opts: CommentComposerOptions
): HTMLElement {
  let body = opts.initialBody ?? "";
  let submitting = false;

  const cancelDraft = () => {
    const ext = opts.callbacks as ExtendedViewerCallbacks;
    ext.onCancelDraft?.();
    card.dispatchEvent(new CustomEvent("af-cancel-draft", { bubbles: true }));
    opts.onCancel();
  };

  const textarea = el("textarea", {
    className: "af-textarea af-inline-textarea",
    rows: "3",
    placeholder: "Add comment... (Ctrl+Enter to save)",
    value: body,
    onInput: (e: Event) => {
      body = (e.target as HTMLTextAreaElement).value;
      opts.onBodyChange?.(body);
    },
    onKeyDown: (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void handleSubmit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelDraft();
      }
    },
  }) as HTMLTextAreaElement;
  textarea.value = body;

  const submitBtn = el(
    "button",
    {
      type: "button",
      className: "af-btn af-btn-primary af-btn-sm",
      onClick: () => {
        void handleSubmit();
      },
    },
    "Add Comment"
  ) as HTMLButtonElement;

  const cancelBtn = el(
    "button",
    {
      type: "button",
      className: "af-btn af-btn-ghost af-btn-sm",
      onClick: () => cancelDraft(),
    },
    "Cancel"
  );

  const card = el(
    "div",
    {
      className: opts.floating
        ? "af-inline-composer af-popover-card"
        : "af-inline-composer",
      onMouseDown: (e: Event) => e.stopPropagation(),
      onClick: (e: Event) => e.stopPropagation(),
    },
    opts.anchorLabel
      ? el(
          "div",
          { className: "af-inline-composer-header" },
          el(
            "span",
            { className: "af-inline-anchor-badge af-mono" },
            createIcon("messageSquare", 12),
            opts.anchorLabel
          )
        )
      : null,
    textarea,
    el(
      "div",
      { className: "af-inline-composer-actions" },
      el("span", { className: "af-shortcut-micro" }, "Esc cancels"),
      el("div", { className: "af-btn-row" }, cancelBtn, submitBtn)
    )
  );

  async function handleSubmit(): Promise<void> {
    if (submitting || !body.trim()) return;
    submitting = true;
    submitBtn.disabled = true;
    const ext = opts.callbacks as ExtendedViewerCallbacks;
    try {
      if (ext.onSubmitDraft) {
        await ext.onSubmitDraft(opts.draft, body);
      } else {
        card.dispatchEvent(
          new CustomEvent("af-submit-draft", {
            detail: { draft: opts.draft, body },
            bubbles: true,
          })
        );
      }
    } finally {
      submitting = false;
      submitBtn.disabled = false;
    }
  }

  if (opts.autoFocus !== false && typeof queueMicrotask === "function") {
    queueMicrotask(() => {
      if (typeof textarea.focus === "function") {
        textarea.focus();
      }
    });
  }

  return card;
}

/** Backwards-friendly export alias for line/block viewers. */
export const renderInlineComposer = renderCommentComposer;

function renderBlobThumbnail(
  sha256: Sha256Hex,
  callbacks: ViewerCallbacks
): HTMLElement {
  const wrap = el("div", { className: "af-popover-snapshot-wrap" });
  const img = el("img", {
    className: "af-popover-snapshot",
    alt: "Anchored crop preview",
    draggable: false,
  }) as HTMLImageElement;

  const directUrl = callbacks.resolveBlobUrl(sha256);
  if (
    callbacks.readBlobBytes &&
    (!directUrl || directUrl.startsWith("af-blob://"))
  ) {
    void callbacks
      .readBlobBytes(sha256)
      .then((bytes) => {
        if (typeof URL !== "undefined" && typeof Blob !== "undefined") {
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          const url = URL.createObjectURL(new Blob([copy], { type: "image/png" }));
          img.src = url;
          img.onload = () => {
            URL.revokeObjectURL(url);
          };
        }
      })
      .catch(() => {
        wrap.classList.add("hidden");
      });
  } else if (directUrl) {
    img.src = directUrl;
  }

  wrap.appendChild(img);
  return wrap;
}

export interface ThreadCardOptions {
  detail: FeedbackDetail;
  anchorLabel?: string;
  expanded: boolean;
  selected: boolean;
  readonly?: boolean;
  floating?: boolean;
  initialReplyText?: string;
  onReplyTextChange?: (text: string) => void;
  onToggleExpand?: (threadId: ThreadId) => void;
  onClosePopover?: () => void;
  callbacks: ViewerCallbacks;
}

/**
 * Compact, chrome-free thread card (rendered inline in Code/Diff/Markdown or as a floating popover in PDF/Image).
 */
export function renderThreadCard(opts: ThreadCardOptions): HTMLElement {
  const { detail, expanded, selected, callbacks } = opts;
  const { item } = detail;

  const drift = detail.resolution?.status;
  const driftText =
    drift && drift.kind !== "exact" ? driftLabel(drift) : null;
  const firstPreview = item.comments[0]?.body ?? "";
  const sourceHints = item.source_hints ?? [];
  const snapSha =
    item.anchor.selector.kind === "spatial_region"
      ? item.anchor.selector.snapshot?.sha256 ?? null
      : null;

  const header = el(
    "div",
    {
      className: "af-inline-thread-header",
      onClick: (e: Event) => {
        e.stopPropagation();
        if (opts.onToggleExpand) {
          callbacks.onSelectThread(item.id);
          opts.onToggleExpand(item.id);
        } else {
          callbacks.onSelectThread(item.id);
        }
      },
    },
    el(
      "div",
      { className: "af-inline-thread-meta" },
      opts.onToggleExpand
        ? el(
            "span",
            { className: "af-chevron-toggle" },
            createIcon(expanded ? "chevronDown" : "chevronRight", 13)
          )
        : null,
      renderStatusPill(item.status),
      opts.anchorLabel
        ? el("span", { className: "af-inline-anchor-tag af-mono" }, opts.anchorLabel)
        : null,
      driftText
        ? el(
            "span",
            { className: `af-drift-pill af-drift-${driftSlug(drift)}` },
            driftText
          )
        : null
    ),
    el(
      "div",
      { className: "af-inline-thread-header-right" },
      el(
        "span",
        { className: "af-msg-count-pill" },
        `${item.comments.length}`
      ),
      opts.onClosePopover
        ? el(
            "button",
            {
              type: "button",
              className: "af-btn af-btn-ghost af-btn-xs",
              title: "Close popover",
              "aria-label": "Close popover",
              onClick: (e: Event) => {
                e.stopPropagation();
                opts.onClosePopover?.();
              },
            },
            createIcon("x", 13)
          )
        : null
    )
  );

  let bodyEl: HTMLElement;
  if (!expanded) {
    bodyEl = el(
      "div",
      {
        className: "af-inline-thread-collapsed",
        onClick: (e: Event) => {
          e.stopPropagation();
          callbacks.onSelectThread(item.id);
          opts.onToggleExpand?.(item.id);
        },
      },
      el("span", { className: "af-inline-preview-text" }, firstPreview)
    );
  } else {
    let replyText = opts.initialReplyText ?? "";
    let busy = false;

    const replyInput = el("textarea", {
      className: "af-textarea af-inline-reply-input",
      rows: "2",
      placeholder:
        item.status === "resolved"
          ? "Reply to reopen thread... (Ctrl+Enter)"
          : "Reply... (Ctrl+Enter)",
      value: replyText,
      onInput: (e: Event) => {
        replyText = (e.target as HTMLTextAreaElement).value;
        opts.onReplyTextChange?.(replyText);
      },
      onKeyDown: (e: KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          void doReply();
        } else if (e.key === "Escape" && opts.onClosePopover) {
          e.preventDefault();
          e.stopPropagation();
          opts.onClosePopover();
        }
      },
    }) as HTMLTextAreaElement;
    replyInput.value = replyText;

    const doReply = async () => {
      if (busy || !replyText.trim() || !callbacks.onReplyThread) return;
      busy = true;
      try {
        await callbacks.onReplyThread(item.id, replyText);
        replyText = "";
        opts.onReplyTextChange?.("");
      } finally {
        busy = false;
      }
    };

    const actionButtons: (HTMLElement | null)[] = [];
    if (!opts.readonly && callbacks.onReplyThread) {
      actionButtons.push(
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-secondary af-btn-xs",
            onClick: () => {
              void doReply();
            },
          },
          "Reply"
        )
      );
    }

    if (!opts.readonly && item.status === "open" && callbacks.onResolveThread) {
      actionButtons.push(
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-resolve af-btn-xs",
            onClick: () => {
              const note = replyText.trim() || undefined;
              if (note) {
                replyText = "";
                opts.onReplyTextChange?.("");
              }
              void callbacks.onResolveThread!(item.id, note);
            },
          },
          "\u2713 Resolve"
        )
      );
    }

    if (
      !opts.readonly &&
      item.status === "resolved" &&
      callbacks.onReopenThread
    ) {
      actionButtons.push(
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-secondary af-btn-xs",
            onClick: () => {
              const note = replyText.trim() || undefined;
              if (note) {
                replyText = "";
                opts.onReplyTextChange?.("");
              }
              void callbacks.onReopenThread!(item.id, note);
            },
          },
          "\u21BA Reopen"
        )
      );
    }

    if (!opts.readonly && callbacks.onDeleteThread) {
      actionButtons.push(
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-ghost-danger af-btn-xs af-delete-icon-btn",
            title: "Delete comment",
            "aria-label": "Delete comment",
            onClick: () => {
              void callbacks.onDeleteThread!(item.id);
            },
          },
          createIcon("trash", 13)
        )
      );
    }

    bodyEl = el(
      "div",
      { className: "af-inline-thread-body" },
      sourceHints.length > 0
        ? el(
            "div",
            { className: "af-source-hints-row" },
            ...sourceHints.map((hint) =>
              renderSourceHintChip(hint, callbacks.onNavigateSourceHint)
            )
          )
        : null,
      snapSha && opts.floating ? renderBlobThumbnail(snapSha, callbacks) : null,
      el(
        "div",
        { className: "af-msg-list" },
        ...item.comments.map((m) => renderCommentEntry(m))
      ),
      !opts.readonly
        ? el(
            "div",
            { className: "af-inline-reply-box" },
            replyInput,
            el("div", { className: "af-btn-row af-thread-action-row" }, ...actionButtons)
          )
        : null
    );
  }

  return el(
    "div",
    {
      className: [
        "af-inline-thread-card",
        `af-inline-card-${item.status}`,
        selected ? "af-inline-card-selected" : "",
        opts.floating ? "af-popover-card" : "",
      ]
        .filter(Boolean)
        .join(" "),
      dataset: { threadId: item.id },
      onMouseDown: (e: Event) => e.stopPropagation(),
      onClick: (e: Event) => e.stopPropagation(),
    },
    header,
    bodyEl
  );
}

/** Backwards-friendly export alias for line/block viewers. */
export const renderInlineThreadCard = renderThreadCard;
