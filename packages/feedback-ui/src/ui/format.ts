import type {
  AddressedInfo,
  AnchorDriftStatus,
  Author,
  FeedbackStatus,
  Severity,
  ThreadMessage,
} from "@agent-feedback/protocol";
import { createIcon } from "../icons.js";
import { el } from "./dom.js";

export function statusLabel(status: FeedbackStatus): string {
  switch (status) {
    case "open":
      return "Open";
    case "needs_clarification":
      return "Needs Clarification";
    case "addressed":
      return "Addressed";
    case "resolved":
      return "Resolved";
  }
}

export function statusSlug(status: FeedbackStatus): string {
  switch (status) {
    case "open":
      return "open";
    case "needs_clarification":
      return "clarification";
    case "addressed":
      return "addressed";
    case "resolved":
      return "resolved";
  }
}

export function severityLabel(severity: Severity): string {
  switch (severity) {
    case "blocking":
      return "Blocking";
    case "major":
      return "Major";
    case "minor":
      return "Minor";
    case "nit":
      return "Nit";
    case "question":
      return "Question";
  }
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
      return "Modified in place";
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

export function renderAuthorBadge(author: Author): HTMLElement {
  const isAgent = author.kind === "agent";
  return el(
    "span",
    {
      className: `af-author-badge ${isAgent ? "af-author-agent" : "af-author-human"}`,
    },
    createIcon(isAgent ? "bot" : "user", 12),
    el("span", {}, author.name),
    isAgent && author.model
      ? el("span", { className: "af-author-meta" }, author.model)
      : null
  );
}

export function renderStatusPill(status: FeedbackStatus): HTMLElement {
  return el(
    "span",
    { className: `af-status-pill af-status-${statusSlug(status)}` },
    el("span", { className: "af-status-dot" }),
    statusLabel(status)
  );
}

export function renderSeverityBadge(
  severity: Severity | null | undefined
): HTMLElement | null {
  if (!severity) return null;
  return el(
    "span",
    { className: `af-severity-badge af-severity-${severity}` },
    severityLabel(severity)
  );
}

export function renderAddressedBox(
  addressed: AddressedInfo,
  onOpenFile?: (path: string) => void
): HTMLElement {
  const metaItems: (HTMLElement | null)[] = [];
  if (addressed.commit_oid) {
    metaItems.push(
      el(
        "span",
        { className: "af-meta-chip af-mono", title: addressed.commit_oid },
        createIcon("gitCommit", 12),
        addressed.commit_oid.slice(0, 7)
      )
    );
  }
  if (addressed.artifact_sha256) {
    metaItems.push(
      el(
        "span",
        {
          className: "af-meta-chip af-mono",
          title: `Artifact SHA-256: ${addressed.artifact_sha256}`,
        },
        `sha:${addressed.artifact_sha256.slice(0, 8)}`
      )
    );
  }

  const touched = addressed.files_touched ?? [];

  return el(
    "div",
    { className: "af-addressed-box" },
    el(
      "div",
      { className: "af-addressed-header" },
      el(
        "span",
        { className: "af-addressed-title" },
        createIcon("checkDouble", 14),
        "Addressed for Verification"
      ),
      renderAuthorBadge(addressed.addressed_by)
    ),
    el("p", { className: "af-addressed-summary" }, addressed.summary),
    touched.length > 0
      ? el(
          "div",
          { className: "af-touched-files" },
          el("span", { className: "af-touched-label" }, "Files touched:"),
          ...touched.map((filePath) =>
            el(
              "button",
              {
                type: "button",
                className: "af-file-chip af-mono",
                title: `Open ${filePath}`,
                onClick: (e: Event) => {
                  e.stopPropagation();
                  onOpenFile?.(filePath);
                },
              },
              filePath
            )
          )
        )
      : null,
    metaItems.length > 0
      ? el("div", { className: "af-addressed-meta" }, ...metaItems)
      : null
  );
}

export function renderMessageEntry(msg: ThreadMessage): HTMLElement {
  const kind = msg.kind;
  const header = el(
    "div",
    { className: "af-msg-header" },
    renderAuthorBadge(msg.author),
    el(
      "span",
      { className: "af-msg-time", title: msg.created_at },
      formatRelativeTime(msg.created_at)
    )
  );

  let bodyEl: HTMLElement;
  let extraClass = "";

  switch (kind.kind) {
    case "comment":
      bodyEl = el("div", { className: "af-msg-body" }, kind.body);
      break;
    case "clarification_requested":
      extraClass = "af-msg-clarification";
      bodyEl = el(
        "div",
        { className: "af-msg-clarification-box" },
        el(
          "div",
          { className: "af-msg-callout-label" },
          createIcon("helpCircle", 13),
          "Clarification Requested"
        ),
        el("div", { className: "af-msg-body" }, kind.question)
      );
      break;
    case "addressed":
      extraClass = "af-msg-event";
      bodyEl = el(
        "div",
        { className: "af-msg-event-text" },
        `Marked addressed: ${kind.info.summary}`
      );
      break;
    case "resolved":
      extraClass = "af-msg-event";
      bodyEl = el(
        "div",
        { className: "af-msg-event-text" },
        `Resolved (${kind.info.disposition})${kind.info.note ? `: ${kind.info.note}` : ""}`
      );
      break;
    case "reopened":
      extraClass = "af-msg-event";
      bodyEl = el(
        "div",
        { className: "af-msg-event-text" },
        `Reopened${kind.reason ? `: ${kind.reason}` : ""}`
      );
      break;
  }

  return el("div", { className: `af-msg-entry ${extraClass}` }, header, bodyEl);
}
