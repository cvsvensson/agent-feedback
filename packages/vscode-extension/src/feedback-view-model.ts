import * as path from "node:path";
import type {
  FeedbackDetail,
  FeedbackStatus,
  FeedbackSummary,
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
 * Formats the first comment body into a compact single-line preview for tree rows.
 */
export function formatCommentPreview(
  detail: FeedbackDetail,
  maxLen = 84
): string {
  const raw = detail.item.comments[0]?.body ?? "";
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
 * Groups threads into `Open (N)` (expanded by default) and `Resolved (M)` (collapsed by default),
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

  const byCreatedAt = (a: T, b: T): number => {
    const cmp = a.detail.item.created_at.localeCompare(
      b.detail.item.created_at
    );
    return cmp !== 0
      ? cmp
      : a.detail.item.id.localeCompare(b.detail.item.id);
  };

  openItems.sort(byCreatedAt);
  resolvedItems.sort(byCreatedAt);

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

function formatSummaryLocation(
  item: FeedbackSummary,
  detail: FeedbackDetail | undefined
): string {
  if (detail) {
    return formatThreadLocationLabel(detail, { fullPath: true });
  }
  const base = item.target_path || item.target_summary;
  if (item.best_source_hint) {
    const hintLoc = `${item.best_source_hint.path}:${formatLineSuffix(item.best_source_hint.lines)}`;
    if (item.best_source_hint.path === item.target_path) {
      return hintLoc;
    }
    return `${base} (source: ${hintLoc})`;
  }
  return base;
}

/**
 * Builds the concise 1-click prompt sent to the IDE AI chat / clipboard by `agentFeedback.sendOpenToAgent`.
 */
export function buildSendOpenFeedbackPrompt(
  items: readonly FeedbackSummary[],
  detailsById?: ReadonlyMap<ThreadId, FeedbackDetail>
): string {
  if (items.length === 0) {
    return "No open feedback comments to send.";
  }

  const lines: string[] = [
    `Please address my ${items.length} open feedback comment(s) in this workspace (inspect full details/crops via agent-feedback list/get and mark each resolved via agent-feedback resolve <id> --reply "..." when fixed):`,
  ];

  for (const item of items) {
    const loc = formatSummaryLocation(item, detailsById?.get(item.id));
    const comment = item.first_comment.replace(/\s+/g, " ").trim();
    lines.push(`- [${item.short_id}] ${loc} — ${comment}`);
  }

  return lines.join("\n");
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
