import type {
  AnchorSelector,
  FeedbackDetail,
  FeedbackStatus,
  Sha256Hex,
  ThreadId,
} from "@agent-feedback/protocol";
import type { DraftAnchorInput, ViewerCallbacks } from "@agent-feedback/protocol";
import { commentAuthorName, incomingNote, originTag } from "@agent-feedback/protocol";
import { createIcon } from "../icons.js";
import { el, focusNoScroll } from "../ui/dom.js";
import {
  driftLabel,
  driftSlug,
  renderCommentEntry,
  renderSourceHintChip,
} from "../ui/format.js";

export interface ExtendedViewerCallbacks extends ViewerCallbacks {
  onSubmitDraft?(
    draft: DraftAnchorInput,
    body: string,
    options?: { copyPrompt?: boolean }
  ): Promise<boolean | void>;
  onCancelDraft?(): void;
  onOpenFilePath?(path: string): void;
  onCopyThreadPrompt?(threadId: ThreadId): Promise<void> | void;
  onAdoptThread?(threadId: ThreadId): Promise<void>;
  onDismissThread?(threadId: ThreadId): Promise<void>;
  onShowChange?(threadId: ThreadId): void;
  onStepThread?(
    direction: "prev" | "next",
    currentThreadId: ThreadId
  ): Promise<void> | void;
  getThreadReviewPosition?(
    threadId: ThreadId
  ): { index: number; total: number } | null;
  headerControlsHost?: HTMLElement | null;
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

export function computeLocalReviewPosition(
  threads: readonly FeedbackDetail[],
  threadId: ThreadId
): { index: number; total: number } | null {
  const idx = threads.findIndex((t) => t.item.id === threadId);
  if (idx < 0 || threads.length === 0) return null;
  return { index: idx + 1, total: threads.length };
}

export interface CommentComposerOptions {
  anchorLabel?: string;
  draft: DraftAnchorInput;
  initialBody?: string;
  onBodyChange?: (body: string) => void;
  onSubmitted?: () => void;
  onCancel: () => void;
  callbacks: ViewerCallbacks;
  floating?: boolean;
  autoFocus?: boolean;
}

/**
 * Calm minimal comment composer:
 * - Floating mode includes a 26px top drag header (`:: New comment` + `×`).
 * - Single clean `<textarea>` + 1-row footer: `[Cancel]` on left, `[Save]` & `[Save & Copy]` on right.
 * - Zero severity dropdowns, zero tag inputs, zero "Esc cancels" micro-text.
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
    placeholder: "Write a comment...",
    value: body,
    onInput: (e: Event) => {
      body = (e.target as HTMLTextAreaElement).value;
      opts.onBodyChange?.(body);
    },
    onKeyDown: (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void handleSubmit(Boolean(e.shiftKey));
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelDraft();
      }
    },
  }) as HTMLTextAreaElement;
  textarea.value = body;

  const cancelBtn = el(
    "button",
    {
      type: "button",
      className: "af-btn af-btn-ghost af-btn-sm",
      onClick: () => cancelDraft(),
    },
    "Cancel"
  );

  const saveBtn = el(
    "button",
    {
      type: "button",
      className: "af-btn af-btn-secondary af-btn-sm",
      title: "Save comment (Ctrl+Enter)",
      onClick: () => {
        void handleSubmit(false);
      },
    },
    "Save"
  ) as HTMLButtonElement;

  const saveAndCopyBtn = el(
    "button",
    {
      type: "button",
      className: "af-btn af-btn-primary af-btn-sm",
      title: "Save comment and copy agent prompt (Ctrl+Shift+Enter)",
      onClick: () => {
        void handleSubmit(true);
      },
    },
    "Save & Copy"
  ) as HTMLButtonElement;

  const closeBtn = el(
    "button",
    {
      type: "button",
      className: "af-btn af-btn-ghost af-btn-xs af-card-close-btn",
      title: "Close",
      "aria-label": "Close composer",
      onClick: (e: Event) => {
        e.stopPropagation();
        cancelDraft();
      },
    },
    createIcon("x", 13)
  );

  const headerEl = opts.floating
    ? el(
        "div",
        { className: "af-floating-drag-bar" },
        el(
          "div",
          { className: "af-drag-title-group" },
          el("span", { className: "af-drag-grip", "aria-hidden": "true" }, "::"),
          el("span", { className: "af-drag-title" }, "New comment")
        ),
        closeBtn
      )
    : opts.anchorLabel
      ? el(
          "div",
          { className: "af-inline-composer-header" },
          el(
            "span",
            { className: "af-inline-anchor-badge af-mono" },
            opts.anchorLabel
          ),
          closeBtn
        )
      : null;

  const bodyWrap = el(
    "div",
    { className: "af-inline-composer-body" },
    textarea,
    el(
      "div",
      { className: "af-inline-composer-actions" },
      cancelBtn,
      el("div", { className: "af-btn-row" }, saveBtn, saveAndCopyBtn)
    )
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
    headerEl,
    bodyWrap
  );

  async function handleSubmit(copyPrompt: boolean): Promise<void> {
    if (submitting || !body.trim()) return;
    submitting = true;
    saveBtn.disabled = true;
    saveAndCopyBtn.disabled = true;
    const ext = opts.callbacks as ExtendedViewerCallbacks;
    try {
      if (ext.onSubmitDraft) {
        const res = await ext.onSubmitDraft(opts.draft, body, { copyPrompt });
        if (res !== false) {
          opts.onSubmitted?.();
        }
      } else {
        card.dispatchEvent(
          new CustomEvent("af-submit-draft", {
            detail: { draft: opts.draft, body, copyPrompt },
            bubbles: true,
          })
        );
        opts.onSubmitted?.();
      }
    } finally {
      submitting = false;
      saveBtn.disabled = false;
      saveAndCopyBtn.disabled = false;
    }
  }

  if (opts.autoFocus !== false && typeof queueMicrotask === "function") {
    queueMicrotask(() => {
      focusNoScroll(textarea);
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
    alt: "Original anchored crop preview",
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
  reviewPosition?: { index: number; total: number } | null;
  initialReplyText?: string;
  onReplyTextChange?: (text: string) => void;
  onToggleExpand?: (threadId: ThreadId) => void;
  onClosePopover?: () => void;
  onStepThread?: (direction: "prev" | "next", threadId: ThreadId) => void;
  callbacks: ViewerCallbacks;
}

/**
 * Calm, unnested thread card:
 * - 3px colored left border (amber Open / green Resolved), zero [• Open] or count pills.
 * - 26px drag bar with `:: ‹ idx/total › ×` (for floating cards).
 * - Flat hairline-separated messages (`You:` / `Agent:` with exact timestamp tooltip).
 * - Resolved footer hides `Reply` and offers `[Reopen]`, `[Reopen & Copy]`, `[🗑]`, plus
 *   `[Accept]` (and `[Show Change]` where the host has it) while the thread awaits review.
 */
export function renderThreadCard(opts: ThreadCardOptions): HTMLElement {
  const { detail, expanded, selected, callbacks } = opts;
  const ext = callbacks as ExtendedViewerCallbacks;
  const { item } = detail;

  const drift = detail.resolution?.status;
  const isDrifted = Boolean(drift && drift.kind !== "exact");
  const driftText = isDrifted ? driftLabel(drift) : null;
  const showCropToggle = Boolean(
    drift && (drift.kind === "modified_in_place" || drift.kind === "detached")
  );
  const firstPreview = item.comments[0]?.body ?? "";
  const sourceHints = item.source_hints ?? [];
  const snapSha =
    item.anchor.selector.kind === "spatial_region"
      ? item.anchor.selector.snapshot?.sha256 ?? null
      : null;

  const reviewPos =
    opts.reviewPosition !== undefined
      ? opts.reviewPosition
      : ext.getThreadReviewPosition?.(item.id) ?? null;

  const handleStep = (direction: "prev" | "next") => {
    if (opts.onStepThread) {
      opts.onStepThread(direction, item.id);
    } else if (ext.onStepThread) {
      void ext.onStepThread(direction, item.id);
    }
  };

  const stepperEl =
    reviewPos && reviewPos.total > 0
      ? el(
          "div",
          {
            className: "af-thread-stepper",
            onClick: (e: Event) => e.stopPropagation(),
          },
          el(
            "button",
            {
              type: "button",
              className: "af-stepper-btn",
              title: "Previous comment (Alt+[)",
              "aria-label": "Previous comment",
              disabled: reviewPos.total <= 1,
              onClick: (e: Event) => {
                e.stopPropagation();
                handleStep("prev");
              },
            },
            "\u2039"
          ),
          el(
            "span",
            { className: "af-stepper-count af-mono" },
            `${reviewPos.index}/${reviewPos.total}`
          ),
          el(
            "button",
            {
              type: "button",
              className: "af-stepper-btn",
              title: "Next comment (Alt+])",
              "aria-label": "Next comment",
              disabled: reviewPos.total <= 1,
              onClick: (e: Event) => {
                e.stopPropagation();
                handleStep("next");
              },
            },
            "\u203A"
          )
        )
      : null;

  const driftBadges = isDrifted
    ? [
        opts.anchorLabel
          ? el("span", { className: "af-inline-anchor-tag af-mono" }, opts.anchorLabel)
          : null,
        driftText
          ? el(
              "span",
              { className: `af-drift-pill af-drift-${driftSlug(drift)}` },
              driftText
            )
          : null,
      ]
    : [];
  const tag = originTag(detail);
  const originTagEl = tag ? el("span", { className: "af-origin-tag" }, tag) : null;

  const header = opts.floating
    ? el(
        "div",
        { className: "af-floating-drag-bar" },
        el(
          "div",
          { className: "af-drag-title-group" },
          el("span", { className: "af-drag-grip", "aria-hidden": "true" }, "::"),
          stepperEl,
          originTagEl,
          ...driftBadges
        ),
        opts.onClosePopover
          ? el(
              "button",
              {
                type: "button",
                className: "af-btn af-btn-ghost af-btn-xs af-card-close-btn",
                title: "Close",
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
    : el(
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
          stepperEl,
          originTagEl,
          ...driftBadges,
          !expanded
            ? el("span", { className: "af-inline-preview-text" }, firstPreview)
            : null
        )
      );

  let bodyEl: HTMLElement | null = null;
  if (expanded) {
    let replyText = opts.initialReplyText ?? "";
    let busy = false;
    const isResolved = item.status === "resolved";

    const replyInput = el("textarea", {
      className: "af-textarea af-inline-reply-input",
      rows: "2",
      placeholder: isResolved
        ? "Follow-up note to reopen..."
        : "Follow-up note...",
      value: replyText,
      onInput: (e: Event) => {
        replyText = (e.target as HTMLTextAreaElement).value;
        opts.onReplyTextChange?.(replyText);
      },
      onKeyDown: (e: KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          if (isResolved) {
            void doReopen(Boolean(e.shiftKey));
          } else {
            void doReply();
          }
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

    const doReopen = async (copyAfter: boolean) => {
      if (busy || !callbacks.onReopenThread) return;
      busy = true;
      const note = replyText.trim() || undefined;
      try {
        await callbacks.onReopenThread(item.id, note);
        if (note) {
          replyText = "";
          opts.onReplyTextChange?.("");
        }
        if (copyAfter) {
          await ext.onCopyThreadPrompt?.(item.id);
        }
      } finally {
        busy = false;
      }
    };

    const actionButtons: (HTMLElement | null)[] = [];
    const note = incomingNote(detail);
    const runOnce = (action: () => Promise<void>) => async () => {
      if (busy) return;
      busy = true;
      try {
        await action();
      } finally {
        busy = false;
      }
    };

    if (note) {
      if (!opts.readonly && ext.onAdoptThread && ext.onDismissThread) {
        actionButtons.push(
          el(
            "button",
            {
              type: "button",
              className: "af-btn af-btn-primary af-btn-xs",
              title: "Keep as my comment",
              onClick: runOnce(() => ext.onAdoptThread!(item.id)),
            },
            "Keep"
          ),
          el(
            "button",
            {
              type: "button",
              className: "af-btn af-btn-ghost-danger af-btn-xs",
              title: "Delete this comment for good",
              onClick: runOnce(() => ext.onDismissThread!(item.id)),
            },
            "Delete"
          )
        );
      }
    } else if (!opts.readonly && !isResolved) {
      if (callbacks.onReplyThread) {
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
      if (callbacks.onResolveThread) {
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
            "Resolve"
          )
        );
      }
      if (ext.onCopyThreadPrompt) {
        const copyBtn = el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-secondary af-btn-xs",
            title: "Copy agent prompt for this comment",
            onClick: async () => {
              await ext.onCopyThreadPrompt!(item.id);
              copyBtn.textContent = "Copied \u2713";
              setTimeout(() => {
                copyBtn.textContent = "Copy";
              }, 1500);
            },
          },
          "Copy"
        ) as HTMLButtonElement;
        actionButtons.push(copyBtn);
      }
    } else if (!opts.readonly && isResolved) {
      if (item.awaiting_review && item.baseline && ext.onShowChange) {
        actionButtons.push(
          el(
            "button",
            {
              type: "button",
              className: "af-btn af-btn-secondary af-btn-xs",
              title: "Show what changed in the file since this comment",
              onClick: () => ext.onShowChange!(item.id),
            },
            "Show Change"
          )
        );
      }
      if (item.awaiting_review && callbacks.onResolveThread) {
        actionButtons.push(
          el(
            "button",
            {
              type: "button",
              className: "af-btn af-btn-resolve af-btn-xs",
              title: "Accept the agent's resolution",
              onClick: () => {
                void callbacks.onResolveThread!(item.id);
              },
            },
            "Accept"
          )
        );
      }
      if (callbacks.onReopenThread) {
        actionButtons.push(
          el(
            "button",
            {
              type: "button",
              className: "af-btn af-btn-secondary af-btn-xs",
              onClick: () => {
                void doReopen(false);
              },
            },
            "Reopen"
          )
        );
        if (ext.onCopyThreadPrompt) {
          actionButtons.push(
            el(
              "button",
              {
                type: "button",
                className: "af-btn af-btn-primary af-btn-xs",
                title: "Reopen thread and copy agent prompt",
                onClick: () => {
                  void doReopen(true);
                },
              },
              "Reopen & Copy"
            )
          );
        }
      }
    } else if (opts.readonly && ext.onCopyThreadPrompt) {
      const copyBtn = el(
        "button",
        {
          type: "button",
          className: "af-btn af-btn-secondary af-btn-xs",
          onClick: async () => {
            await ext.onCopyThreadPrompt!(item.id);
            copyBtn.textContent = "Copied \u2713";
            setTimeout(() => {
              copyBtn.textContent = "Copy";
            }, 1500);
          },
        },
        "Copy"
      ) as HTMLButtonElement;
      actionButtons.push(copyBtn);
    }

    if (!note && !opts.readonly && callbacks.onDeleteThread) {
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

    let cropWrap: HTMLElement | null = null;
    let cropToggleEl: HTMLElement | null = null;
    if (snapSha && showCropToggle) {
      let cropExpanded = false;
      const cropBtn = el(
        "button",
        {
          type: "button",
          className: "af-btn af-btn-ghost af-btn-xs af-crop-toggle-btn",
          onClick: (e: Event) => {
            e.stopPropagation();
            cropExpanded = !cropExpanded;
            cropBtn.textContent = cropExpanded
              ? "Hide original crop"
              : "View original crop";
            if (cropExpanded) {
              if (!cropWrap) {
                cropWrap = renderBlobThumbnail(snapSha, callbacks);
                cropToggleEl?.appendChild(cropWrap);
              }
              cropWrap.classList.remove("hidden");
            } else {
              cropWrap?.classList.add("hidden");
            }
          },
        },
        "View original crop"
      );
      cropToggleEl = el("div", { className: "af-crop-toggle-wrap" }, cropBtn);
    }

    bodyEl = el(
      "div",
      { className: "af-inline-thread-body" },
      note ? el("div", { className: "af-origin-note" }, note) : null,
      el(
        "div",
        { className: "af-msg-list" },
        ...item.comments.map((m) =>
          renderCommentEntry(m, commentAuthorName(detail, m.author))
        )
      ),
      sourceHints.length > 0
        ? el(
            "div",
            { className: "af-source-hints-row" },
            ...sourceHints.map((hint) =>
              renderSourceHintChip(hint, callbacks.onNavigateSourceHint)
            )
          )
        : null,
      cropToggleEl,
      !opts.readonly && !note
        ? el(
            "div",
            { className: "af-inline-reply-box" },
            replyInput,
            el("div", { className: "af-btn-row af-thread-action-row" }, ...actionButtons)
          )
        : actionButtons.length > 0
          ? el("div", { className: "af-btn-row af-thread-action-row" }, ...actionButtons)
          : null
    );
  }

  return el(
    "div",
    {
      className: [
        "af-inline-thread-card",
        `af-inline-card-${detail.item.incoming ? "incoming" : item.status}`,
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
