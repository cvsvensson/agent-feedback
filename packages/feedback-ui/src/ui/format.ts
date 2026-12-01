import type {
  AnchorDriftStatus,
  AuthorKind,
  CommentMessage,
  FeedbackDetail,
  FeedbackStatus,
  SourceHint,
} from "@agent-feedback/protocol";
import { createIcon } from "../icons.js";
import { el } from "./dom.js";

export function statusLabel(status: FeedbackStatus): string {
  return status === "open" ? "Open" : "Resolved";
}

export function statusSlug(status: FeedbackStatus): string {
  return status === "open" ? "open" : "resolved";
}

/**
 * Like `statusSlug`, but `incoming` for an Incoming thread and `review` for a resolved
 * thread awaiting the user's review.
 */
export function markerSlug(detail: FeedbackDetail): string {
  if (detail.item.incoming) return "incoming";
  return detail.item.awaiting_review ? "review" : statusSlug(detail.item.status);
}

export function authorLabel(author: AuthorKind): string {
  return author === "agent" ? "Agent" : "You";
}

export function driftLabel(
  drift: AnchorDriftStatus | null | undefined
): string | null {
  if (!drift) return null;
  switch (drift.kind) {
    case "exact":
      return "Exact";
    case "shifted":
      return "Shifted";
    case "modified_in_place":
      return "Modified";
    case "ambiguous":
      return "Ambiguous";
    case "detached":
      return "Detached";
    case "committed_in_head":
      return "Committed";
    case "reverted":
      return "Reverted";
  }
}

export function driftSlug(
  drift: AnchorDriftStatus | null | undefined
): string {
  if (!drift) return "exact";
  if (drift.kind === "modified_in_place") return "modified";
  if (drift.kind === "committed_in_head") return "committed";
  return drift.kind;
}

export function formatExactTimestamp(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toLocaleString();
}

export function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return iso.slice(0, 10);
}

export function renderAuthorBadge(author: AuthorKind): HTMLElement {
  const isAgent = author === "agent";
  return el(
    "span",
    {
      className: `af-author-badge ${isAgent ? "af-author-agent" : "af-author-user"}`,
    },
    createIcon(isAgent ? "bot" : "user", 11),
    el("span", {}, authorLabel(author))
  );
}

export function renderSourceHintChip(
  hint: SourceHint,
  onNavigate?: (hint: SourceHint) => void
): HTMLElement {
  const lineText =
    hint.lines.end_line > hint.lines.start_line
      ? `${hint.lines.start_line}-${hint.lines.end_line}`
      : `${hint.lines.start_line}`;
  const label = `\u2197 ${hint.path}:${lineText}`;
  return el(
    "button",
    {
      type: "button",
      className: "af-source-hint-chip af-mono",
      title: hint.note
        ? `${hint.resolver} (${hint.confidence}): ${hint.note}`
        : `Jump to ${hint.path}:${lineText} (${hint.resolver})`,
      onClick: (e: Event) => {
        e.stopPropagation();
        onNavigate?.(hint);
      },
    },
    label
  );
}

/**
 * Renders a flat, unnested message row separated by 1px hairlines.
 * Exact timestamps appear on hover tooltip rather than inline clutter.
 */
export function renderCommentEntry(
  msg: CommentMessage,
  authorName: string = authorLabel(msg.author)
): HTMLElement {
  const isAgent = msg.author === "agent";
  const exactTime = formatExactTimestamp(msg.created_at);
  return el(
    "div",
    {
      className: `af-comment-entry af-comment-${msg.author}`,
      title: exactTime,
    },
    el(
      "span",
      {
        className: `af-comment-author ${isAgent ? "af-author-agent" : "af-author-user"}`,
        title: exactTime,
      },
      `${authorName}:`
    ),
    " ",
    el("span", { className: "af-comment-body" }, msg.body)
  );
}
