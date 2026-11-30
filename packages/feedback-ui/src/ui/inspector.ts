import type {
  FeedbackDetail,
  ResolutionDisposition,
  ThreadId,
} from "@agent-feedback/protocol";
import {
  extractSelectorLineSpan,
  formatLineSpan,
} from "../core/selection.js";
import { getTargetPath, type StudioState, type StudioStore } from "../core/store.js";
import { createIcon } from "../icons.js";
import { clearChildren, el } from "./dom.js";
import {
  driftLabel,
  driftSlug,
  formatRelativeTime,
  renderAddressedBox,
  renderAuthorBadge,
  renderMessageEntry,
  renderSeverityBadge,
  renderStatusPill,
} from "./format.js";

export interface InspectorView {
  element: HTMLElement;
  update(state: StudioState): void;
  focusReply(): void;
}

function getQuoteText(detail: FeedbackDetail): string | null {
  const sel = detail.item.anchor.selector;
  if ("quote" in sel && sel.quote?.exact) {
    return sel.quote.exact;
  }
  return null;
}

function formatAnchorLocation(detail: FeedbackDetail): string {
  const target = detail.item.anchor.target;
  const path =
    target.kind === "workspace_file"
      ? target.path
      : target.kind === "git_diff_entry"
        ? target.new_path
        : target.display_name;
  const sel = detail.resolution?.resolved_selector ?? detail.item.anchor.selector;
  if (sel.kind === "whole_artifact") {
    return `${path} (Whole File)`;
  }
  const span = extractSelectorLineSpan(sel);
  return span ? `${path}:${formatLineSpan(span)}` : path;
}

export function createInspectorView(store: StudioStore): InspectorView {
  const replyDrafts = new Map<ThreadId, string>();
  let confirmDeleteForId: ThreadId | null = null;
  let lastRenderedSignature = "";

  const element = el("aside", {
    className: "af-inspector",
    "aria-label": "Thread inspector",
  });

  function focusReply(): void {
    const ta = element.querySelector(
      'textarea[data-role="inspector-reply"]'
    ) as HTMLTextAreaElement | null;
    if (ta) {
      ta.focus();
    }
  }

  function renderEmptyState(state: StudioState): void {
    const activeThreads = store.getActiveTargetThreads();
    const activePath = getTargetPath(state.selectedTarget);

    element.appendChild(
      el(
        "div",
        { className: "af-inspector-empty" },
        el("h3", { className: "af-inspector-empty-title" }, "Thread Inspector"),
        el(
          "p",
          { className: "af-inspector-empty-sub" },
          state.counts.addressed > 0
            ? `${state.counts.addressed} addressed item${state.counts.addressed === 1 ? "" : "s"} ready for verification. Press j to step through the queue or a to approve.`
            : "Select a thread or click + on any line or Markdown block to start a review thread."
        ),
        activeThreads.length > 0 && activePath
          ? el(
              "div",
              { className: "af-inspector-file-summary" },
              el(
                "div",
                { className: "af-inspector-section-label" },
                `Threads in ${activePath} (${activeThreads.length})`
              ),
              ...activeThreads.map((t) =>
                el(
                  "button",
                  {
                    type: "button",
                    className: "af-inspector-mini-card",
                    onClick: () => {
                      void store.selectThread(t.item.id, {
                        openFile: false,
                        scroll: true,
                      });
                    },
                  },
                  el(
                    "div",
                    { className: "af-inspector-mini-top" },
                    renderStatusPill(t.item.status),
                    el("span", { className: "af-short-id af-mono" }, `#${t.item.id.slice(0, 8)}`)
                  ),
                  el(
                    "div",
                    { className: "af-inspector-mini-loc af-mono" },
                    formatAnchorLocation(t)
                  )
                )
              )
            )
          : null,
        el(
          "div",
          { className: "af-shortcut-card" },
          el("div", { className: "af-inspector-section-label" }, "Keyboard Loop"),
          el("div", { className: "af-shortcut-row" }, el("kbd", {}, "j / k"), el("span", {}, "Next / previous thread")),
          el("div", { className: "af-shortcut-row" }, el("kbd", {}, "a"), el("span", {}, "Approve addressed & advance")),
          el("div", { className: "af-shortcut-row" }, el("kbd", {}, "r"), el("span", {}, "Focus reply box")),
          el("div", { className: "af-shortcut-row" }, el("kbd", {}, "Esc"), el("span", {}, "Close active draft"))
        )
      )
    );
  }

  function renderThreadDetail(
    detail: FeedbackDetail,
    state: StudioState
  ): void {
    const { item } = detail;
    const isReadOnly = state.capabilities.isReadOnly;
    const drift = detail.resolution?.status;
    const driftText = driftLabel(drift);
    const quote = getQuoteText(detail);

    let replyText = replyDrafts.get(item.id) ?? "";
    let disposition: ResolutionDisposition = "fixed";
    let busy = false;

    const replyTextarea = el("textarea", {
      className: "af-textarea af-inspector-reply-input",
      rows: "3",
      "data-role": "inspector-reply",
      placeholder:
        item.status === "needs_clarification"
          ? "Answer agent clarification (automatically reopens to Open)..."
          : item.status === "addressed" || item.status === "resolved"
            ? "Reply to reopen and ask for changes (Cmd/Ctrl+Enter)..."
            : "Add a reply (Cmd/Ctrl+Enter)...",
      value: replyText,
      onInput: (e: Event) => {
        replyText = (e.target as HTMLTextAreaElement).value;
        replyDrafts.set(item.id, replyText);
      },
      onKeyDown: (e: KeyboardEvent) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          void handleReply();
        }
      },
    }) as HTMLTextAreaElement;
    replyTextarea.value = replyText;

    const dispositionSelect = el(
      "select",
      {
        className: "af-select af-select-sm",
        "aria-label": "Resolution disposition",
        onChange: (e: Event) => {
          disposition = (e.target as HTMLSelectElement)
            .value as ResolutionDisposition;
        },
      },
      el("option", { value: "fixed" }, "Fixed"),
      el("option", { value: "wont_fix" }, "Won't fix"),
      el("option", { value: "obsolete" }, "Obsolete"),
      el("option", { value: "duplicate" }, "Duplicate")
    ) as HTMLSelectElement;
    dispositionSelect.value = disposition;

    async function handleReply(): Promise<void> {
      if (busy || !replyText.trim()) return;
      busy = true;
      const submitted = replyText;
      const res = await store.replyThread(item.id, submitted);
      busy = false;
      if (res) {
        replyDrafts.delete(item.id);
      }
    }

    const header = el(
      "div",
      { className: "af-inspector-header" },
      el(
        "div",
        { className: "af-inspector-badges" },
        renderStatusPill(item.status),
        renderSeverityBadge(item.severity),
        el(
          "span",
          { className: "af-short-id af-mono", title: item.id },
          `#${item.id.slice(0, 8)}`
        )
      ),
      driftText
        ? el(
            "span",
            { className: `af-drift-pill af-drift-${driftSlug(drift)}` },
            driftText
          )
        : null
    );

    const anchorCard = el(
      "div",
      { className: "af-inspector-anchor" },
      el(
        "div",
        { className: "af-inspector-anchor-top" },
        el(
          "span",
          { className: "af-inspector-loc af-mono" },
          formatAnchorLocation(detail)
        ),
        el(
          "button",
          {
            type: "button",
            className: "af-btn af-btn-ghost af-btn-xs",
            onClick: () => {
              void store.selectThread(item.id, {
                openFile: true,
                scroll: true,
              });
            },
          },
          "Jump",
          createIcon("arrowRight", 12)
        )
      ),
      quote
        ? el("pre", { className: "af-inspector-quote af-mono" }, quote)
        : null
    );

    const addressedSection = item.addressed
      ? renderAddressedBox(item.addressed, (filePath) => {
          void store.openPath(filePath);
        })
      : null;

    const resolvedSection = item.resolved
      ? el(
          "div",
          { className: "af-resolved-box" },
          el(
            "div",
            { className: "af-resolved-header" },
            el(
              "span",
              { className: "af-resolved-title" },
              createIcon("check", 14),
              `Resolved · ${item.resolved.disposition}`
            ),
            renderAuthorBadge(item.resolved.resolved_by)
          ),
          item.resolved.note
            ? el("p", { className: "af-resolved-note" }, item.resolved.note)
            : null,
          el(
            "span",
            { className: "af-msg-time" },
            formatRelativeTime(item.resolved.resolved_at)
          )
        )
      : null;

    const messagesEl = el(
      "div",
      { className: "af-inspector-messages" },
      el(
        "div",
        { className: "af-inspector-section-label" },
        `Conversation (${item.messages.length})`
      ),
      el(
        "div",
        { className: "af-msg-list" },
        ...item.messages.map((m) => renderMessageEntry(m))
      )
    );

    let footerEl: HTMLElement | null = null;
    if (!isReadOnly) {
      const isConfirmingDelete = confirmDeleteForId === item.id;
      footerEl = el(
        "div",
        { className: "af-inspector-footer" },
        replyTextarea,
        el(
          "div",
          { className: "af-inspector-action-row" },
          el(
            "button",
            {
              type: "button",
              className: "af-btn af-btn-secondary af-btn-sm",
              onClick: () => {
                void handleReply();
              },
            },
            item.status === "needs_clarification"
              ? "Reply & Reopen"
              : "Reply"
          ),
          item.status !== "resolved"
            ? el(
                "div",
                { className: "af-resolve-group" },
                dispositionSelect,
                el(
                  "button",
                  {
                    type: "button",
                    className: "af-btn af-btn-approve af-btn-sm",
                    onClick: () => {
                      if (item.status === "addressed" && disposition === "fixed") {
                        void store.approveAndAdvance(item.id);
                      } else {
                        void store.resolveThread(item.id, disposition);
                      }
                    },
                  },
                  createIcon("check", 13),
                  item.status === "addressed"
                    ? "Approve & Resolve"
                    : "Resolve"
                )
              )
            : null,
          item.status === "addressed" || item.status === "resolved"
            ? el(
                "button",
                {
                  type: "button",
                  className: "af-btn af-btn-ghost af-btn-sm",
                  onClick: () => {
                    void store.reopenThread(item.id);
                  },
                },
                createIcon("rotateCcw", 13),
                "Reopen"
              )
            : null
        ),
        el(
          "div",
          { className: "af-inspector-danger-row" },
          isConfirmingDelete
            ? el(
                "div",
                { className: "af-btn-row" },
                el(
                  "button",
                  {
                    type: "button",
                    className: "af-btn af-btn-danger af-btn-xs",
                    onClick: () => {
                      confirmDeleteForId = null;
                      void store.deleteThread(item.id);
                    },
                  },
                  "Confirm Delete"
                ),
                el(
                  "button",
                  {
                    type: "button",
                    className: "af-btn af-btn-ghost af-btn-xs",
                    onClick: () => {
                      confirmDeleteForId = null;
                      lastRenderedSignature = "";
                      update(store.getSnapshot());
                    },
                  },
                  "Cancel"
                )
              )
            : el(
                "button",
                {
                  type: "button",
                  className: "af-btn af-btn-ghost-danger af-btn-xs",
                  onClick: () => {
                    confirmDeleteForId = item.id;
                    lastRenderedSignature = "";
                    update(store.getSnapshot());
                  },
                },
                createIcon("trash", 12),
                "Delete Thread"
              )
        )
      );
    }

    element.appendChild(header);
    element.appendChild(anchorCard);
    if (addressedSection) element.appendChild(addressedSection);
    if (resolvedSection) element.appendChild(resolvedSection);
    element.appendChild(messagesEl);
    if (footerEl) element.appendChild(footerEl);
  }

  function update(state: StudioState): void {
    const detail = store.getSelectedThreadDetail();
    const activeTargetThreads = store.getActiveTargetThreads();
    const sig = detail
      ? `detail:${detail.item.id}:${detail.etag}:${detail.resolution?.status.kind ?? "none"}:${confirmDeleteForId ?? ""}:${state.capabilities.isReadOnly}`
      : `empty:${getTargetPath(state.selectedTarget) ?? ""}:${state.counts.addressed}:${activeThreadsSignature(activeTargetThreads)}`;

    if (sig === lastRenderedSignature) {
      return;
    }

    const activeEl = document.activeElement;
    const replyHadFocus = Boolean(
      activeEl &&
        activeEl.getAttribute("data-role") === "inspector-reply" &&
        element.contains(activeEl)
    );
    const prevScroll = element.scrollTop;

    lastRenderedSignature = sig;
    clearChildren(element);

    if (detail) {
      renderThreadDetail(detail, state);
    } else {
      renderEmptyState(state);
    }

    element.scrollTop = prevScroll;
    if (replyHadFocus) {
      focusReply();
    }
  }

  return { element, update, focusReply };
}

function activeThreadsSignature(threads: readonly FeedbackDetail[]): string {
  return threads.map((t) => `${t.item.id}:${t.etag}`).join(",");
}
