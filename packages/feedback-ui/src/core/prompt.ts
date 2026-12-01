import type {
  AnchorSelector,
  FeedbackDetail,
  SourceHint,
} from "@agent-feedback/protocol";

export interface FormatPromptOptions {
  workspaceName?: string;
  workspaceRoot?: string;
  cliBinary?: string;
}

function formatTargetSummary(detail: FeedbackDetail): string {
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

function formatSelectorLocation(selector: AnchorSelector): string {
  switch (selector.kind) {
    case "text_range": {
      const s = selector.lines;
      return s.start_line === s.end_line
        ? `line ${s.start_line}`
        : `lines ${s.start_line}-${s.end_line}`;
    }
    case "markdown_block": {
      const s = selector.source_lines;
      if (s) {
        return s.start_line === s.end_line
          ? `markdown ${selector.block_kind}, line ${s.start_line}`
          : `markdown ${selector.block_kind}, lines ${s.start_line}-${s.end_line}`;
      }
      return `markdown ${selector.block_kind}`;
    }
    case "diff_range": {
      const span = selector.new_lines ?? selector.old_lines;
      if (span) {
        const prefix = selector.side === "old" ? "-" : "+";
        return span.start_line === span.end_line
          ? `diff ${selector.side}, ${prefix}${span.start_line}`
          : `diff ${selector.side}, ${prefix}${span.start_line}..${span.end_line}`;
      }
      return `diff ${selector.side}`;
    }
    case "pdf_text": {
      const page = selector.segments[0]?.page;
      return page ? `pdf text, p.${page}` : "pdf text";
    }
    case "spatial_region": {
      const pagePrefix = selector.page ? `p.${selector.page}, ` : "";
      if (selector.geometry.kind === "rect") {
        const { x, y, w, h } = selector.geometry;
        return `spatial region, ${pagePrefix}x=${x.toFixed(2)}..${(x + w).toFixed(2)} y=${y.toFixed(2)}..${(y + h).toFixed(2)}`;
      }
      const { x, y } = selector.geometry;
      return `spatial point, ${pagePrefix}x=${x.toFixed(2)} y=${y.toFixed(2)}`;
    }
    case "whole_artifact":
      return "whole file";
  }
}

function formatSourceHint(hint: SourceHint): string {
  const linePart =
    hint.lines.end_line > hint.lines.start_line
      ? `${hint.lines.start_line}-${hint.lines.end_line}`
      : `${hint.lines.start_line}`;
  return `\`${hint.path}:${linePart}\``;
}

/**
 * Unified single-comment agent prompt formatter (used in standalone HTTP/mock modes).
 * Keeps full comment text, replies, quote, source hints, crop blob paths, and resolve command.
 */
export function formatSingleThreadPrompt(
  detail: FeedbackDetail,
  options?: FormatPromptOptions
): string {
  const { item } = detail;
  const workspaceName = options?.workspaceName || "Workspace";
  const cli = options?.cliBinary || "agent-feedback";
  const shortId = item.id.slice(0, 8);
  const selector = detail.resolution?.resolved_selector ?? item.anchor.selector;
  const targetPath = formatTargetSummary(detail);
  const locationDesc = formatSelectorLocation(selector);

  const lines: string[] = [
    `Address this feedback comment in workspace \`${workspaceName}\`:`,
    "",
    `- [${shortId}] \`${targetPath}\` (${locationDesc})`,
  ];

  if (
    "quote" in selector &&
    selector.quote &&
    selector.quote.exact.trim().length > 0
  ) {
    lines.push(`  - Quote: \`${selector.quote.exact.replace(/\s+/g, " ").trim()}\``);
  }

  if (selector.kind === "spatial_region" && selector.snapshot) {
    const snapPath = `.agent-feedback/blobs/${selector.snapshot.sha256}.png`;
    const ctxPath = selector.context_snapshot
      ? `.agent-feedback/blobs/${selector.context_snapshot.sha256}.png`
      : null;
    lines.push(
      ctxPath
        ? `  - Crop image: \`${snapPath}\` (context: \`${ctxPath}\`)`
        : `  - Crop image: \`${snapPath}\``
    );
  }

  if (item.source_hints && item.source_hints.length > 0) {
    const hintsText = item.source_hints.map(formatSourceHint).join(", ");
    lines.push(`  - Likely source: ${hintsText}`);
  }

  const first = item.comments[0];
  if (first) {
    lines.push(`  - Comment: ${first.body}`);
  }
  for (let i = 1; i < item.comments.length; i++) {
    const msg = item.comments[i]!;
    const role = msg.author === "agent" ? "Agent" : "You";
    lines.push(`  - ${role}: ${msg.body}`);
  }

  lines.push("");
  lines.push("Resolve when fixed via MCP `resolve_feedback` or CLI:");
  lines.push(`\`${cli} resolve ${shortId} --reply "<summary>" --as agent\``);

  return lines.join("\n");
}
