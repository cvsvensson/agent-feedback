import * as path from "node:path";
import type {
  FeedbackDetail,
  LineSpan,
  ThreadId,
} from "@agent-feedback/protocol";
import { effectiveSelector } from "@agent-feedback/protocol";

export type ThreadSection = "incoming" | "open" | "review" | "resolved";

/** Incoming threads from one PDF. */
export interface IncomingSourceGroup<T extends { detail: FeedbackDetail }> {
  key: string;
  label: string;
  items: T[];
}

export interface FeedbackTreeGroupData<T extends { detail: FeedbackDetail }> {
  kind: "group";
  section: ThreadSection;
  label: string;
  count: number;
  expandedByDefault: boolean;
  items: T[];
  /** Only for the Incoming section, in the same order as `items`. */
  sources?: IncomingSourceGroup<T>[];
}

/** The thread list of a to-review or resolved walkthrough, kept while its threads change section. */
export interface PinnedWalk {
  section: ThreadSection;
  threadIds: ThreadId[];
}

export interface ReviewPositionResult<T extends { detail: FeedbackDetail }> {
  list: T[];
  index: number;
  total: number;
  pinned: PinnedWalk | null;
}

export interface StepReviewOptions {
  direction: "prev" | "next";
  currentThreadId?: ThreadId | null;
  pinned?: PinnedWalk | null;
}

export interface StepReviewResult<T extends { detail: FeedbackDetail }> {
  target: T | null;
  index: number;
  total: number;
  list: T[];
  pinned: PinnedWalk | null;
}

function getTargetRelPath(detail: FeedbackDetail): string {
  const target = detail.item.anchor.target;
  switch (target.kind) {
    case "workspace_file":
      return target.path;
    case "git_diff_entry":
      return target.new_path;
  }
}

function formatLineSuffix(span: LineSpan): string {
  return span.end_line > span.start_line
    ? `${span.start_line}-${span.end_line}`
    : `${span.start_line}`;
}

function compareIsoTimestampsAsc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return ta - tb;
  }
  return a.localeCompare(b);
}

function compareIsoTimestampsDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return tb - ta;
  }
  return b.localeCompare(a);
}

function sortByCreatedAsc<T extends { detail: FeedbackDetail }>(
  items: T[]
): T[] {
  return items.sort((a, b) => {
    const cmp = compareIsoTimestampsAsc(
      a.detail.item.created_at,
      b.detail.item.created_at
    );
    return cmp !== 0
      ? cmp
      : a.detail.item.id.localeCompare(b.detail.item.id);
  });
}

function sortByUpdatedDesc<T extends { detail: FeedbackDetail }>(
  items: T[]
): T[] {
  return items.sort((a, b) => {
    const cmp = compareIsoTimestampsDesc(
      a.detail.item.updated_at,
      b.detail.item.updated_at
    );
    return cmp !== 0
      ? cmp
      : a.detail.item.id.localeCompare(b.detail.item.id);
  });
}

/**
 * Formats a concise file + line/page summary for a feedback thread.
 * Examples: `sample.md:17`, `sample.pdf (p.1)`, `sample.png`.
 */
export function formatThreadLocationLabel(
  detail: FeedbackDetail,
  options?: { fullPath?: boolean }
): string {
  const relPath = getTargetRelPath(detail);
  const displayPath = options?.fullPath
    ? relPath
    : path.posix.basename(relPath) || relPath;
  const sel = effectiveSelector(detail);

  switch (sel.kind) {
    case "text_range":
      return `${displayPath}:${formatLineSuffix(sel.lines)}`;
    case "markdown_block":
      return sel.source_lines
        ? `${displayPath}:${formatLineSuffix(sel.source_lines)}`
        : displayPath;
    case "diff_range":
      if (sel.side === "old" && sel.old_lines) {
        return `${displayPath}:-${formatLineSuffix(sel.old_lines)}`;
      }
      if (sel.new_lines) {
        return `${displayPath}:${formatLineSuffix(sel.new_lines)}`;
      }
      if (sel.old_lines) {
        return `${displayPath}:-${formatLineSuffix(sel.old_lines)}`;
      }
      return `${displayPath} (diff)`;
    case "pdf_text": {
      const page = sel.segments[0]?.page;
      return page ? `${displayPath} (p.${page})` : displayPath;
    }
    case "spatial_region":
      return sel.page ? `${displayPath} (p.${sel.page})` : displayPath;
    case "notebook_cell":
      return `${displayPath} cell ${sel.cell_index}:${formatLineSuffix(sel.lines)}`;
    case "whole_artifact":
      return displayPath;
  }
}

/**
 * Formats a compact single-line preview for tree rows, front-loading `"↳ Agent: "`
 * when the latest reply is from the agent so narrow `260px` sidebars show it first.
 */
export function formatCommentPreview(
  detail: FeedbackDetail,
  maxLen = 84
): string {
  const comments = detail.item.comments;
  const latest =
    comments.length > 0 ? comments[comments.length - 1] : undefined;

  if (comments.length > 1 && latest?.author === "agent") {
    const replyNormalized =
      latest.body.replace(/\s+/g, " ").trim() || "(empty reply)";
    const prefixed = `↳ Agent: ${replyNormalized}`;
    if (prefixed.length <= maxLen) {
      return prefixed;
    }
    return `${prefixed.slice(0, Math.max(1, maxLen - 3))}...`;
  }

  const raw = latest?.body ?? comments[0]?.body ?? "";
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "(empty comment)";
  }
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLen - 3))}...`;
}

/**
 * Sidebar section of a thread; `incoming` holds threads the user has not kept yet,
 * `review` resolved threads awaiting user review.
 */
export function threadSection(detail: FeedbackDetail): ThreadSection {
  if (detail.item.incoming) return "incoming";
  if (detail.item.status === "open") return "open";
  return detail.item.awaiting_review ? "review" : "resolved";
}

/** The thread's section for menus; `reviewChange` when Show Change has a copy to compare with. */
export function threadContextValue(detail: FeedbackDetail): string {
  const section = threadSection(detail);
  return section === "review" && detail.item.baseline ? "reviewChange" : section;
}

const SECTION_LABELS: Record<ThreadSection, string> = {
  incoming: "Incoming",
  open: "Open",
  review: "To review",
  resolved: "Resolved",
};

function incomingSourceOf(detail: FeedbackDetail): { key: string; label: string } {
  const pdfPath = getTargetRelPath(detail);
  return { key: `pdf:${pdfPath}`, label: path.posix.basename(pdfPath) || pdfPath };
}

/** Incoming threads by PDF path; creation order within each. */
function groupIncomingBySource<T extends { detail: FeedbackDetail }>(
  entries: T[]
): IncomingSourceGroup<T>[] {
  const byKey = new Map<string, IncomingSourceGroup<T>>();
  for (const entry of sortByCreatedAsc(entries)) {
    const { key, label } = incomingSourceOf(entry.detail);
    const group = byKey.get(key) ?? { key, label, items: [] };
    group.items.push(entry);
    byKey.set(key, group);
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Splits threads into sections: Incoming in sidebar order, Open and To review in
 * creation order, Resolved newest `updated_at` first.
 */
function groupBySection<T extends { detail: FeedbackDetail }>(
  entries: readonly T[]
): Record<ThreadSection, T[]> & { sources: IncomingSourceGroup<T>[] } {
  const groups: Record<ThreadSection, T[]> = {
    incoming: [],
    open: [],
    review: [],
    resolved: [],
  };
  for (const entry of entries) {
    groups[threadSection(entry.detail)].push(entry);
  }
  const sources = groupIncomingBySource(groups.incoming);
  sortByCreatedAsc(groups.open);
  sortByCreatedAsc(groups.review);
  sortByUpdatedDesc(groups.resolved);
  return { ...groups, incoming: sources.flatMap((s) => s.items), sources };
}

/** The threads of the `Resolved` section: resolved and accepted, never awaiting review or Incoming. */
export function resolvedSectionThreads<T extends { detail: FeedbackDetail }>(
  entries: readonly T[]
): T[] {
  return groupBySection(entries).resolved;
}

/**
 * Groups threads into `Incoming (N)` (only when non-empty, split by source),
 * `Open (N)`, `To review (M)` (all expanded) and `Resolved (K)` (collapsed),
 * returning an empty list when no threads exist.
 */
export function buildFeedbackTreeGroups<T extends { detail: FeedbackDetail }>(
  entries: readonly T[]
): Array<FeedbackTreeGroupData<T>> {
  if (entries.length === 0) {
    return [];
  }
  const groups = groupBySection(entries);
  const sections: ThreadSection[] =
    groups.incoming.length > 0
      ? ["incoming", "open", "review", "resolved"]
      : ["open", "review", "resolved"];
  return sections.map((section) => ({
    kind: "group",
    section,
    label: `${SECTION_LABELS[section]} (${groups[section].length})`,
    count: groups[section].length,
    expandedByDefault: section !== "resolved",
    items: groups[section],
    ...(section === "incoming" ? { sources: groups.sources } : {}),
  }));
}

interface ReviewScope<T> {
  list: T[];
  pinned: PinnedWalk | null;
}

function resolveReviewListForScope<T extends { detail: FeedbackDetail }>(
  entries: readonly T[],
  currentThreadId?: ThreadId | null,
  pinned?: PinnedWalk | null
): ReviewScope<T> {
  if (entries.length === 0) {
    return { list: [], pinned: null };
  }

  const groups = groupBySection(entries);
  const byId = new Map<ThreadId, T>();
  for (const entry of entries) {
    byId.set(entry.detail.item.id, entry);
  }

  // Open threads are stepped live; other walkthroughs are pinned so a thread keeps
  // its place after it is used, accepted or reopened.
  const scopeOf = (section: ThreadSection): ReviewScope<T> => ({
    list: groups[section],
    pinned:
      section === "open"
        ? null
        : { section, threadIds: groups[section].map((r) => r.detail.item.id) },
  });

  if (currentThreadId && byId.has(currentThreadId)) {
    if (pinned) {
      // A review walkthrough also takes in threads that came up for review since it began.
      const ids =
        pinned.section === "review"
          ? [
              ...pinned.threadIds,
              ...groups.review
                .map((r) => r.detail.item.id)
                .filter((id) => !pinned.threadIds.includes(id)),
            ]
          : pinned.threadIds;
      if (ids.includes(currentThreadId)) {
        const list = ids.flatMap((id) => byId.get(id) ?? []);
        return {
          list,
          pinned: {
            section: pinned.section,
            threadIds: list.map((r) => r.detail.item.id),
          },
        };
      }
    }

    return scopeOf(threadSection(byId.get(currentThreadId)!.detail));
  }

  const start = (["open", "review", "resolved", "incoming"] as const).find(
    (section) => groups[section].length > 0
  );
  return scopeOf(start ?? "resolved");
}

/**
 * Computes the 1-based `(index, total)` position of a thread inside its active
 * review list (its section, or a pinned walkthrough).
 */
export function resolveThreadReviewPosition<T extends { detail: FeedbackDetail }>(
  entries: readonly T[],
  threadId: ThreadId,
  pinned?: PinnedWalk | null
): ReviewPositionResult<T> {
  const scope = resolveReviewListForScope(entries, threadId, pinned);
  const idx = scope.list.findIndex((r) => r.detail.item.id === threadId);
  return {
    list: scope.list,
    index: idx >= 0 ? idx + 1 : 0,
    total: scope.list.length,
    pinned: scope.pinned,
  };
}

/**
 * Steps workspace-wide to the next or previous review comment across all files
 * (code, diffs, Markdown, PDFs, and images), wrapping smoothly at boundaries.
 */
export function stepReviewThread<T extends { detail: FeedbackDetail }>(
  entries: readonly T[],
  options: StepReviewOptions
): StepReviewResult<T> {
  const { list, pinned } = resolveReviewListForScope(
    entries,
    options.currentThreadId,
    options.pinned
  );

  if (list.length === 0) {
    return {
      target: null,
      index: 0,
      total: 0,
      list: [],
      pinned: null,
    };
  }

  const currentIdx = options.currentThreadId
    ? list.findIndex((r) => r.detail.item.id === options.currentThreadId)
    : -1;

  const nextIdx =
    currentIdx === -1
      ? options.direction === "next"
        ? 0
        : list.length - 1
      : options.direction === "next"
        ? (currentIdx + 1) % list.length
        : (currentIdx - 1 + list.length) % list.length;

  return {
    target: list[nextIdx]!,
    index: nextIdx + 1,
    total: list.length,
    list,
    pinned,
  };
}
