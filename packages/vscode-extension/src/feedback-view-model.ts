import * as path from "node:path";
import type {
  FeedbackDetail,
  FeedbackStatus,
  LineSpan,
  ThreadId,
} from "@agent-feedback/protocol";
import { effectiveSelector } from "./uri-anchor";

export interface FeedbackTreeGroupData<T extends { detail: FeedbackDetail }> {
  kind: "group";
  status: FeedbackStatus;
  label: string;
  count: number;
  expandedByDefault: boolean;
  items: T[];
}

export interface ReviewPositionResult<T extends { detail: FeedbackDetail }> {
  list: T[];
  index: number;
  total: number;
}

export interface StepReviewOptions {
  direction: "prev" | "next";
  currentThreadId?: ThreadId | null;
  pinnedThreadIds?: readonly ThreadId[] | null;
}

export interface StepReviewResult<T extends { detail: FeedbackDetail }> {
  target: T | null;
  index: number;
  total: number;
  list: T[];
  pinnedThreadIds: ThreadId[] | null;
}

function getTargetRelPath(detail: FeedbackDetail): string {
  const target = detail.item.anchor.target;
  switch (target.kind) {
    case "workspace_file":
      return target.path;
    case "git_diff_entry":
      return target.new_path;
    case "external_artifact":
      return target.display_name;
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

function sortOpenEntries<T extends { detail: FeedbackDetail }>(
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

function sortResolvedEntries<T extends { detail: FeedbackDetail }>(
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
 * Groups threads into `Open (N)` (expanded by default, chronological) and
 * `Resolved (M)` (collapsed by default, newest `updated_at` first),
 * returning an empty list when no threads exist.
 */
export function buildFeedbackTreeGroups<T extends { detail: FeedbackDetail }>(
  entries: readonly T[]
): Array<FeedbackTreeGroupData<T>> {
  if (entries.length === 0) {
    return [];
  }

  const openItems: T[] = [];
  const resolvedItems: T[] = [];

  for (const entry of entries) {
    if (entry.detail.item.status === "open") {
      openItems.push(entry);
    } else {
      resolvedItems.push(entry);
    }
  }

  sortOpenEntries(openItems);
  sortResolvedEntries(resolvedItems);

  return [
    {
      kind: "group",
      status: "open",
      label: `Open (${openItems.length})`,
      count: openItems.length,
      expandedByDefault: true,
      items: openItems,
    },
    {
      kind: "group",
      status: "resolved",
      label: `Resolved (${resolvedItems.length})`,
      count: resolvedItems.length,
      expandedByDefault: false,
      items: resolvedItems,
    },
  ];
}

function resolveReviewListForScope<T extends { detail: FeedbackDetail }>(
  entries: readonly T[],
  currentThreadId?: ThreadId | null,
  pinnedThreadIds?: readonly ThreadId[] | null
): { list: T[]; pinnedThreadIds: ThreadId[] | null } {
  if (entries.length === 0) {
    return { list: [], pinnedThreadIds: null };
  }

  const openItems: T[] = [];
  const resolvedItems: T[] = [];
  const byId = new Map<ThreadId, T>();

  for (const entry of entries) {
    byId.set(entry.detail.item.id, entry);
    if (entry.detail.item.status === "open") {
      openItems.push(entry);
    } else {
      resolvedItems.push(entry);
    }
  }

  sortOpenEntries(openItems);
  sortResolvedEntries(resolvedItems);

  if (currentThreadId && byId.has(currentThreadId)) {
    if (pinnedThreadIds && pinnedThreadIds.includes(currentThreadId)) {
      const pinnedRecords: T[] = [];
      for (const id of pinnedThreadIds) {
        const rec = byId.get(id);
        if (rec) {
          pinnedRecords.push(rec);
        }
      }
      if (pinnedRecords.length > 0) {
        return {
          list: pinnedRecords,
          pinnedThreadIds: pinnedRecords.map((r) => r.detail.item.id),
        };
      }
    }

    const current = byId.get(currentThreadId)!;
    if (current.detail.item.status === "open") {
      return { list: openItems, pinnedThreadIds: null };
    }
    return {
      list: resolvedItems,
      pinnedThreadIds: resolvedItems.map((r) => r.detail.item.id),
    };
  }

  if (openItems.length > 0) {
    return { list: openItems, pinnedThreadIds: null };
  }

  return {
    list: resolvedItems,
    pinnedThreadIds: resolvedItems.map((r) => r.detail.item.id),
  };
}

/**
 * Computes the 1-based `(index, total)` position of a thread inside its active
 * review list (`Open` threads, `Resolved` threads, or a pinned walkthrough).
 */
export function resolveThreadReviewPosition<T extends { detail: FeedbackDetail }>(
  entries: readonly T[],
  threadId: ThreadId,
  pinnedThreadIds?: readonly ThreadId[] | null
): ReviewPositionResult<T> {
  const { list } = resolveReviewListForScope(
    entries,
    threadId,
    pinnedThreadIds
  );
  const idx = list.findIndex((r) => r.detail.item.id === threadId);
  return {
    list,
    index: idx >= 0 ? idx + 1 : 0,
    total: list.length,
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
  const { list, pinnedThreadIds } = resolveReviewListForScope(
    entries,
    options.currentThreadId,
    options.pinnedThreadIds
  );

  if (list.length === 0) {
    return {
      target: null,
      index: 0,
      total: 0,
      list: [],
      pinnedThreadIds: null,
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
    pinnedThreadIds,
  };
}

const KNOWN_FALLBACK_CHAT_COMMANDS = [
  "antigravity.sendTextToChat",
  "antigravity.chat.open",
  "antigravity.focusChat",
  "windsurf.cascade.focus",
  "cascade.focus",
  "codeium.openCascade",
  "aichat.newchataction",
  "composer.startComposerPrompt",
  "workbench.action.chat.focusInput",
  "workbench.panel.chat.view.copilot.focus",
];

/**
 * Resolves ordered AI chat commands to invoke after copying the prompt to clipboard.
 */
export function resolveChatOpenCandidates(
  availableCommands: readonly string[]
): {
  primaryQueryCommand: string | null;
  fallbackFocusCommands: string[];
} {
  const commandSet = new Set(availableCommands);
  const primaryQueryCommand = commandSet.has("workbench.action.chat.open")
    ? "workbench.action.chat.open"
    : null;

  const fallbackFocusCommands: string[] = [];
  const seen = new Set<string>();
  for (const cmd of KNOWN_FALLBACK_CHAT_COMMANDS) {
    if (commandSet.has(cmd) && !seen.has(cmd)) {
      seen.add(cmd);
      fallbackFocusCommands.push(cmd);
    }
  }

  for (const cmd of availableCommands) {
    if (
      !seen.has(cmd) &&
      cmd !== "workbench.action.chat.open" &&
      /^(antigravity|cascade|windsurf|cursor)\..*(chat|cascade|composer).*(open|focus|new|send)/i.test(
        cmd
      )
    ) {
      seen.add(cmd);
      fallbackFocusCommands.push(cmd);
    }
  }

  return { primaryQueryCommand, fallbackFocusCommands };
}
