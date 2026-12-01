import type {
  FeedbackDetail,
  LineSpan,
  SourceHint,
} from "@agent-feedback/protocol";
import { effectiveSelector } from "./uri-anchor";

export interface PromptFormatOptions {
  workspaceName: string;
  workspaceRoot?: string;
  binaryPath?: string | null;
}

export interface WorkspacePromptSectionInput {
  workspaceName: string;
  workspaceRoot?: string;
  binaryPath?: string | null;
  details: readonly FeedbackDetail[];
}

function formatLineSpan(span: LineSpan): string {
  return span.end_line > span.start_line
    ? `${span.start_line}-${span.end_line}`
    : `${span.start_line}`;
}

/**
 * Quotes a resolved `agent-feedback` binary path if it contains whitespace.
 */
export function formatCliBinaryInvocation(binaryPath?: string | null): string {
  const trimmed = binaryPath?.trim();
  if (!trimmed) {
    return "agent-feedback";
  }
  return /\s/.test(trimmed) ? `"${trimmed}"` : trimmed;
}

function formatResolveCliCommand(
  shortId: string,
  binaryPath?: string | null
): string {
  return `${formatCliBinaryInvocation(binaryPath)} resolve ${shortId} --reply "Summary of fix" --as agent`;
}

function getTargetFileDisplay(detail: FeedbackDetail): string {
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

function formatInlineCode(text: string): string {
  const matches = text.match(/`+/g);
  const maxRun = matches
    ? matches.reduce((max, m) => Math.max(max, m.length), 0)
    : 0;
  const fence = "`".repeat(maxRun + 1);
  const needsPad = text.startsWith("`") || text.endsWith("`");
  return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function formatMultilineField(label: string, text: string): string[] {
  if (!text.includes("\n")) {
    return [`  - ${label}: ${text}`];
  }
  const lines = text.split(/\r?\n/);
  return [`  - ${label}:`, ...lines.map((line) => `    ${line}`)];
}

function formatQuoteLines(quoteText: string): string[] {
  if (!quoteText) {
    return [];
  }
  if (!quoteText.includes("\n")) {
    return [`  - Quote: ${formatInlineCode(quoteText)}`];
  }
  const lines = quoteText.split(/\r?\n/);
  return ["  - Quote:", ...lines.map((line) => `    ${line}`)];
}

function formatSourceHintsLine(hints: readonly SourceHint[]): string | null {
  if (hints.length === 0) {
    return null;
  }
  const formatted = hints.map((hint) => {
    const loc = `\`${hint.path}:${formatLineSpan(hint.lines)}\``;
    return `${loc} (${hint.resolver}, ${hint.confidence})`;
  });
  return hints.length === 1
    ? `  - Likely source: ${formatted[0]}`
    : `  - Likely sources: ${formatted.join(", ")}`;
}

interface SelectorSummary {
  location: string;
  descriptor: string;
  quote: string | null;
  tightCropPath: string | null;
  contextCropPath: string | null;
  nearbyText: string | null;
}

function summarizeSelector(detail: FeedbackDetail): SelectorSummary {
  const filePath = getTargetFileDisplay(detail);
  const sel = effectiveSelector(detail);

  switch (sel.kind) {
    case "text_range": {
      const cols =
        sel.lines.start_col != null || sel.lines.end_col != null
          ? `, cols ${sel.lines.start_col ?? 0}..${sel.lines.end_col ?? "eol"}`
          : "";
      const scope =
        sel.heading_or_symbol_path && sel.heading_or_symbol_path.length > 0
          ? `, ${sel.heading_or_symbol_path.join(" > ")}`
          : "";
      return {
        location: `${filePath}:${formatLineSpan(sel.lines)}`,
        descriptor: `text range${cols}${scope}`,
        quote: sel.quote.exact || null,
        tightCropPath: null,
        contextCropPath: null,
        nearbyText: null,
      };
    }

    case "diff_range": {
      const span =
        sel.side === "old" && sel.old_lines
          ? sel.old_lines
          : (sel.new_lines ?? sel.old_lines ?? null);
      const hunk = sel.hunk_header ? `, ${sel.hunk_header}` : "";
      return {
        location: span ? `${filePath}:${formatLineSpan(span)}` : filePath,
        descriptor: `git diff, ${sel.side} side${hunk}`,
        quote: sel.quote.exact || null,
        tightCropPath: null,
        contextCropPath: null,
        nearbyText: null,
      };
    }

    case "markdown_block": {
      const heading =
        sel.heading_path.length > 0
          ? ` in ${sel.heading_path.join(" > ")}`
          : "";
      return {
        location: sel.source_lines
          ? `${filePath}:${formatLineSpan(sel.source_lines)}`
          : filePath,
        descriptor: `markdown ${sel.block_kind}${heading}`,
        quote: sel.quote.exact || null,
        tightCropPath: null,
        contextCropPath: null,
        nearbyText: null,
      };
    }

    case "pdf_text": {
      const pages: number[] = [];
      for (const seg of sel.segments) {
        if (!pages.includes(seg.page)) {
          pages.push(seg.page);
        }
      }
      pages.sort((a, b) => a - b);
      const pageLabel =
        pages.length === 0
          ? ""
          : pages.length === 1
            ? `p.${pages[0]}`
            : `pp.${pages[0]}-${pages[pages.length - 1]}`;
      const firstRect = sel.segments[0]?.rects[0];
      const rectLabel = firstRect
        ? `, x=${firstRect.x.toFixed(2)}..${(firstRect.x + firstRect.w).toFixed(2)} y=${firstRect.y.toFixed(2)}..${(firstRect.y + firstRect.h).toFixed(2)}`
        : "";
      return {
        location: pageLabel ? `${filePath} (${pageLabel})` : filePath,
        descriptor: `PDF text${rectLabel}`,
        quote: sel.quote.exact || null,
        tightCropPath: null,
        contextCropPath: null,
        nearbyText: null,
      };
    }

    case "spatial_region": {
      const pageLabel = sel.page != null ? `p.${sel.page}` : "";
      const geom =
        sel.geometry.kind === "point"
          ? `point, x=${sel.geometry.x.toFixed(2)} y=${sel.geometry.y.toFixed(2)}`
          : `x=${sel.geometry.x.toFixed(2)}..${(sel.geometry.x + sel.geometry.w).toFixed(2)} y=${sel.geometry.y.toFixed(2)}..${(sel.geometry.y + sel.geometry.h).toFixed(2)}`;
      return {
        location: pageLabel ? `${filePath} (${pageLabel})` : filePath,
        descriptor: `spatial region, ${geom}`,
        quote: null,
        tightCropPath: sel.snapshot
          ? `.agent-feedback/blobs/${sel.snapshot.sha256}.png`
          : null,
        contextCropPath: sel.context_snapshot
          ? `.agent-feedback/blobs/${sel.context_snapshot.sha256}.png`
          : null,
        nearbyText: sel.nearby_text?.trim() || null,
      };
    }

    case "whole_artifact":
      return {
        location: filePath,
        descriptor: "whole file",
        quote: null,
        tightCropPath: null,
        contextCropPath: null,
        nearbyText: null,
      };
  }
}

function formatThreadEntryLines(
  detail: FeedbackDetail,
  options: {
    binaryPath?: string | null;
    includePerThreadResolveCli: boolean;
  }
): string[] {
  const shortId = detail.item.id.slice(0, 8);
  const summary = summarizeSelector(detail);
  const lines: string[] = [
    `- [${shortId}] \`${summary.location}\` (${summary.descriptor})`,
  ];

  if (summary.tightCropPath && summary.contextCropPath) {
    lines.push(
      `  - Crop image: \`${summary.tightCropPath}\` (context: \`${summary.contextCropPath}\`)`
    );
  } else if (summary.tightCropPath) {
    lines.push(`  - Crop image: \`${summary.tightCropPath}\``);
  } else if (summary.contextCropPath) {
    lines.push(`  - Context crop image: \`${summary.contextCropPath}\``);
  }

  if (summary.nearbyText) {
    lines.push(...formatMultilineField("Nearby text", summary.nearbyText));
  }

  if (summary.quote) {
    lines.push(...formatQuoteLines(summary.quote));
  }

  const hintLine = formatSourceHintsLine(detail.item.source_hints ?? []);
  if (hintLine) {
    lines.push(hintLine);
  }

  const driftKind = detail.resolution?.status.kind;
  if (driftKind && driftKind !== "exact") {
    lines.push(`  - Anchor status: ${driftKind}`);
  }

  const comments = detail.item.comments;
  if (comments.length > 0) {
    const first = comments[0]!;
    const firstLabel =
      comments.length === 1 && first.author === "user"
        ? "Comment"
        : `Comment (${first.author === "agent" ? "Agent" : "User"})`;
    lines.push(...formatMultilineField(firstLabel, first.body));

    for (const reply of comments.slice(1)) {
      const who = reply.author === "agent" ? "Agent" : "User";
      lines.push(...formatMultilineField(`Reply (${who})`, reply.body));
    }
  }

  if (options.includePerThreadResolveCli) {
    lines.push(
      `  - Resolve CLI: \`${formatResolveCliCommand(shortId, options.binaryPath)}\``
    );
  }

  return lines;
}

function formatWorkspaceContext(options: {
  workspaceName: string;
  workspaceRoot?: string;
}): string {
  const root = options.workspaceRoot?.trim();
  return root
    ? `\`${options.workspaceName}\` (\`${root}\`)`
    : `\`${options.workspaceName}\``;
}

/**
 * Formats a single full `FeedbackDetail` into a complete, untruncated handoff
 * prompt ready to paste into Antigravity or Claude Code (`ui_design_spec.md §3`).
 */
export function formatThreadPromptForAgent(
  detail: FeedbackDetail,
  options: PromptFormatOptions
): string {
  const shortId = detail.item.id.slice(0, 8);
  const ws = formatWorkspaceContext(options);
  const lines: string[] = [
    `Address this feedback comment in workspace ${ws}:`,
    "",
    ...formatThreadEntryLines(detail, {
      binaryPath: options.binaryPath,
      includePerThreadResolveCli: false,
    }),
    "",
    `Resolve when fixed via MCP \`resolve_feedback\` (id: \`${shortId}\`) or CLI:`,
    `\`${formatResolveCliCommand(shortId, options.binaryPath)}\``,
  ];

  return lines.join("\n");
}

/**
 * Formats all open `FeedbackDetail` threads for a workspace, grouped cleanly by
 * file with zero truncation of comments, replies, quotes, source hints, or crops.
 */
export function formatAllOpenPromptForAgent(
  details: readonly FeedbackDetail[],
  options: PromptFormatOptions
): string {
  const ws = formatWorkspaceContext(options);
  if (details.length === 0) {
    return `No open feedback comments in workspace ${ws}.`;
  }

  const grouped = new Map<string, FeedbackDetail[]>();
  for (const detail of details) {
    const fileKey = getTargetFileDisplay(detail);
    let bucket = grouped.get(fileKey);
    if (!bucket) {
      bucket = [];
      grouped.set(fileKey, bucket);
    }
    bucket.push(detail);
  }

  const countLabel =
    details.length === 1
      ? "this 1 open feedback comment"
      : `these ${details.length} open feedback comments`;

  const lines: string[] = [
    `Address ${countLabel} in workspace ${ws}:`,
  ];

  for (const [filePath, fileDetails] of grouped.entries()) {
    lines.push("", `### \`${filePath}\``, "");
    for (let i = 0; i < fileDetails.length; i += 1) {
      if (i > 0) {
        lines.push("");
      }
      lines.push(
        ...formatThreadEntryLines(fileDetails[i]!, {
          binaryPath: options.binaryPath,
          includePerThreadResolveCli: true,
        })
      );
    }
  }

  lines.push(
    "",
    "Resolve each fixed item via MCP `resolve_feedback` or its CLI `resolve <short_id> --reply \"...\" --as agent` command above."
  );

  return lines.join("\n");
}

/**
 * Formats open feedback across one or more workspace folders.
 */
export function formatMultiWorkspaceOpenPromptForAgent(
  sections: readonly WorkspacePromptSectionInput[]
): string {
  const nonEmpty = sections.filter((s) => s.details.length > 0);
  if (nonEmpty.length === 0) {
    return "No open feedback comments.";
  }
  return nonEmpty
    .map((section) =>
      formatAllOpenPromptForAgent(section.details, {
        workspaceName: section.workspaceName,
        workspaceRoot: section.workspaceRoot,
        binaryPath: section.binaryPath,
      })
    )
    .join("\n\n---\n\n");
}
