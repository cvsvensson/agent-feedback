import type {
  AnchorDriftStatus,
  CommentMessage,
  FeedbackDetail,
  FeedbackStatus,
  SourceHint,
} from "@agent-feedback/protocol";
import { el } from "./dom.js";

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

function formatExactTimestamp(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toLocaleString();
}

/** A source hint as a chip; it is a plain label when the host cannot open source files. */
export function renderSourceHintChip(
  hint: SourceHint,
  onNavigate?: (hint: SourceHint) => void
): HTMLElement {
  const lineText =
    hint.lines.end_line > hint.lines.start_line
      ? `${hint.lines.start_line}-${hint.lines.end_line}`
      : `${hint.lines.start_line}`;
  const location = `${hint.path}:${lineText}`;
  const detail = hint.note
    ? `${hint.resolver} (${hint.confidence}): ${hint.note}`
    : null;
  if (!onNavigate) {
    return el(
      "span",
      {
        className: "af-source-hint-chip af-mono",
        title: detail ?? `Source: ${location} (${hint.resolver})`,
      },
      location
    );
  }
  return el(
    "button",
    {
      type: "button",
      className: "af-source-hint-chip af-mono",
      title: detail ?? `Jump to ${location} (${hint.resolver})`,
      onClick: (e: Event) => {
        e.stopPropagation();
        onNavigate(hint);
      },
    },
    `↗ ${location}`
  );
}

/**
 * Renders a flat, unnested message row separated by 1px hairlines.
 * Exact timestamps appear on hover tooltip rather than inline clutter.
 */
export function renderCommentEntry(
  msg: CommentMessage,
  authorName: string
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
