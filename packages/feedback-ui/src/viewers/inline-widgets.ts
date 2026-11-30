import type {
  AnchorSelector,
  FeedbackDetail,
  FeedbackStatus,
  Severity,
  ThreadId,
} from "@agent-feedback/protocol";
import type { DraftAnchorInput, ViewerCallbacks } from "@agent-feedback/protocol";
import { createIcon } from "../icons.js";
import { el } from "../ui/dom.js";
import {
  driftLabel,
  driftSlug,
  renderAddressedBox,
  renderAuthorBadge,
  renderMessageEntry,
  renderSeverityBadge,
  renderStatusPill,
} from "../ui/format.js";

export interface ExtendedViewerCallbacks extends ViewerCallbacks {
  onSubmitDraft?(
    draft: DraftAnchorInput,
    body: string,
    severity: Severity | null
  ): Promise<void>;
  onOpenFilePath?(path: string): void;
}

const STATUS_WEIGHT: Record<FeedbackStatus, number> = {
  open: 4,
  needs_clarification: 3,
  addressed: 2,
  resolved: 1,
};

export function highestPriorityStatus(
  threads: readonly FeedbackDetail[]
): FeedbackStatus | null {
  let best: FeedbackStatus | null = null;
  let bestWeight = -1;
  for (const t of threads) {
    const w = STATUS_WEIGHT[t.item.status];
    if (w > bestWeight) {
      bestWeight = w;
      best = t.item.status;
    }
  }
  return best;
}

export function getEffectiveSelector(detail: FeedbackDetail): AnchorSelector {
  return detail.resolution?.resolved_selector ?? detail.item.anchor.selector;
}

export interface InlineComposerOptions {
  anchorLabel: string;
  draft: DraftAnchorInput;
  initialBody?: string;
  initialSeverity?: Severity | null;
  onBodyChange?: (body: string) => void;
  onSeverityChange?: (severity: Severity | null) => void;
  onCancel: () => void;
  callbacks: ViewerCallbacks;
}

/**
 * Shared inline draft comment composer card rendered below selected code lines or Markdown blocks.
 */
export function renderInlineComposer(
  opts: InlineComposerOptions
): HTMLElement {
  let body = opts.initialBody ?? "";
  let severity: Severity | null = opts.initialSeverity ?? null;
  let submitting = false;

  const severitySelect = el(
    "select",
    {
      className: "af-select af-select-sm",
      "aria-label": "Comment severity",
      onChange: (e: Event) => {
        const val = (e.target as HTMLSelectElement).value;
        severity = val ? (val as Severity) : null;
        opts.onSeverityChange?.(severity);
      },
    },
    el("option", { value: "" }, "Severity: Default"),
    el("option", { value: "blocking" }, "Blocking"),
    el("option", { value: "major" }, "Major"),
    el("option", { value: "minor" }, "Minor"),
    el("option", { value: "nit" }, "Nit"),
    el("option", { value: "question" }, "Question")
  ) as HTMLSelectElement;
  severitySelect.value = severity ?? "";

  const cancelDraft = () => {
    card.dispatchEvent(new CustomEvent("af-cancel-draft", { bubbles: true }));
    opts.onCancel();
  };

  const textarea = el("textarea", {
    className: "af-textarea af-inline-textarea",
    rows: "3",
    placeholder: "Leave review feedback (Cmd/Ctrl+Enter to submit)...",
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

  const card = el(
    "div",
    { className: "af-inline-composer" },
    el(
      "div",
      { className: "af-inline-composer-header" },
      el(
        "span",
        { className: "af-inline-anchor-badge af-mono" },
        createIcon("messageSquare", 13),
        opts.anchorLabel
      ),
      severitySelect
    ),
    textarea,
    el(
      "div",
      { className: "af-inline-composer-actions" },
      el("span", { className: "af-shortcut-micro" }, "Cmd/Ctrl+Enter submit · Esc cancel"),
      el(
        "div",
        { className: "af-btn-row" },
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-ghost af-btn-sm",
            onClick: () => cancelDraft(),
          },
          "Cancel"
        ),
        submitBtn
      )
    )
  );

  async function handleSubmit(): Promise<void> {
    if (submitting || !body.trim()) return;
    submitting = true;
    submitBtn.disabled = true;
    const ext = opts.callbacks as ExtendedViewerCallbacks;
    try {
      if (ext.onSubmitDraft) {
        await ext.onSubmitDraft(opts.draft, body, severity);
      } else {
        card.dispatchEvent(
          new CustomEvent("af-submit-draft", {
            detail: { draft: opts.draft, body, severity },
            bubbles: true,
          })
        );
      }
    } finally {
      submitting = false;
      submitBtn.disabled = false;
    }
  }

  return card;
}

export interface InlineThreadCardOptions {
  detail: FeedbackDetail;
  anchorLabel: string;
  expanded: boolean;
  selected: boolean;
  readonly?: boolean;
  initialReplyText?: string;
  onReplyTextChange?: (text: string) => void;
  onToggleExpand: (threadId: ThreadId) => void;
  callbacks: ViewerCallbacks;
}

/**
 * Shared expandable inline thread card rendered below anchored code lines or Markdown blocks.
 */
export function renderInlineThreadCard(
  opts: InlineThreadCardOptions
): HTMLElement {
  const { detail, expanded, selected, callbacks } = opts;
  const { item } = detail;
  const ext = callbacks as ExtendedViewerCallbacks;

  const drift = detail.resolution?.status;
  const driftText =
    drift && drift.kind !== "exact" ? driftLabel(drift) : null;

  const firstMsg = item.messages[0];
  const firstPreview = firstMsg
    ? firstMsg.kind.kind === "comment"
      ? firstMsg.kind.body
      : firstMsg.kind.kind === "clarification_requested"
        ? firstMsg.kind.question
        : ""
    : "";

  const header = el(
    "div",
    {
      className: "af-inline-thread-header",
      onClick: () => {
        callbacks.onSelectThread(item.id);
        opts.onToggleExpand(item.id);
      },
    },
    el(
      "div",
      { className: "af-inline-thread-meta" },
      el(
        "span",
        { className: "af-chevron-toggle" },
        createIcon(expanded ? "chevronDown" : "chevronRight", 14)
      ),
      renderStatusPill(item.status),
      renderSeverityBadge(item.severity),
      el("span", { className: "af-short-id af-mono" }, `#${item.id.slice(0, 8)}`),
      el("span", { className: "af-inline-anchor-tag af-mono" }, opts.anchorLabel),
      driftText
        ? el(
            "span",
            { className: `af-drift-pill af-drift-${driftSlug(drift)}` },
            driftText
          )
        : null,
      renderAuthorBadge(item.created_by)
    ),
    el(
      "span",
      { className: "af-msg-count-pill" },
      `${item.messages.length} msg${item.messages.length === 1 ? "" : "s"}`
    )
  );

  let bodyEl: HTMLElement;
  if (!expanded) {
    bodyEl = el(
      "div",
      {
        className: "af-inline-thread-collapsed",
        onClick: () => {
          callbacks.onSelectThread(item.id);
          opts.onToggleExpand(item.id);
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
        item.status === "needs_clarification"
          ? "Answer clarification (reopens thread to Open)..."
          : item.status === "addressed" || item.status === "resolved"
            ? "Reply to reopen and request follow-up..."
            : "Write a reply (Cmd/Ctrl+Enter)...",
      value: replyText,
      onInput: (e: Event) => {
        replyText = (e.target as HTMLTextAreaElement).value;
        opts.onReplyTextChange?.(replyText);
      },
      onKeyDown: (e: KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          void doReply();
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
            className: "af-btn af-btn-secondary af-btn-sm",
            onClick: () => {
              void doReply();
            },
          },
          item.status === "needs_clarification" ? "Reply & Reopen" : "Reply"
        )
      );
    }
    if (
      !opts.readonly &&
      item.status !== "resolved" &&
      callbacks.onResolveThread
    ) {
      actionButtons.push(
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-approve af-btn-sm",
            onClick: () => {
              void callbacks.onResolveThread!(item.id);
            },
          },
          createIcon("check", 13),
          item.status === "addressed" ? "Approve & Resolve" : "Resolve"
        )
      );
    }
    if (
      !opts.readonly &&
      (item.status === "addressed" || item.status === "resolved") &&
      callbacks.onReopenThread
    ) {
      actionButtons.push(
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-ghost af-btn-sm",
            onClick: () => {
              void callbacks.onReopenThread!(item.id);
            },
          },
          createIcon("rotateCcw", 13),
          "Reopen"
        )
      );
    }

    bodyEl = el(
      "div",
      { className: "af-inline-thread-body" },
      item.addressed
        ? renderAddressedBox(item.addressed, (filePath) => {
            if (ext.onOpenFilePath) {
              ext.onOpenFilePath(filePath);
            } else {
              header.dispatchEvent(
                new CustomEvent("af-open-file", {
                  detail: { path: filePath },
                  bubbles: true,
                })
              );
            }
          })
        : null,
      el(
        "div",
        { className: "af-msg-list" },
        ...item.messages.map((m) => renderMessageEntry(m))
      ),
      !opts.readonly
        ? el(
            "div",
            { className: "af-inline-reply-box" },
            replyInput,
            el("div", { className: "af-btn-row" }, ...actionButtons)
          )
        : null
    );
  }

  return el(
    "div",
    {
      className: `af-inline-thread-card af-inline-card-${item.status} ${selected ? "af-inline-card-selected" : ""}`,
      dataset: { threadId: item.id },
    },
    header,
    bodyEl
  );
}
