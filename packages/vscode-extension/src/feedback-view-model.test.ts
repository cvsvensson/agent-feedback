import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type {
  FeedbackDetail,
  FeedbackSummary,
  ThreadId,
} from "@agent-feedback/protocol";
import {
  buildFeedbackTreeGroups,
  buildSendOpenFeedbackPrompt,
  formatCommentPreview,
  formatThreadLocationLabel,
  resolveChatOpenCandidates,
} from "./feedback-view-model";

function makeDetail(
  partial: {
    id: ThreadId;
    status: "open" | "resolved";
    createdAt: string;
    body: string;
    target: FeedbackDetail["item"]["anchor"]["target"];
    selector: FeedbackDetail["item"]["anchor"]["selector"];
  }
): FeedbackDetail {
  return {
    etag: "a".repeat(64),
    resolution: null,
    item: {
      schema_version: 1,
      id: partial.id,
      status: partial.status,
      anchor: {
        target: partial.target,
        selector: partial.selector,
      },
      source_hints: [],
      created_at: partial.createdAt,
      updated_at: partial.createdAt,
      comments: [
        {
          id: "99999999-0000-4000-8000-000000000001",
          author: "user",
          body: partial.body,
          created_at: partial.createdAt,
        },
      ],
    },
  };
}

test("formatThreadLocationLabel formats code, markdown, diff, PDF, and image anchors concisely", () => {
  const mdDetail = makeDetail({
    id: "00000001-0000-4000-8000-000000000001",
    status: "open",
    createdAt: "2026-11-30T10:00:00Z",
    body: "Fix typo",
    target: {
      kind: "workspace_file",
      path: "docs/sample.md",
      media_type: "markdown",
    },
    selector: {
      kind: "markdown_block",
      heading_path: ["Intro"],
      block_kind: "paragraph",
      block_ordinal: 1,
      quote: { exact: "Hello", prefix: "", suffix: "" },
      source_lines: { start_line: 17, end_line: 17 },
    },
  });
  assert.equal(formatThreadLocationLabel(mdDetail), "sample.md:17");
  assert.equal(
    formatThreadLocationLabel(mdDetail, { fullPath: true }),
    "docs/sample.md:17"
  );

  const pdfDetail = makeDetail({
    id: "00000002-0000-4000-8000-000000000002",
    status: "open",
    createdAt: "2026-11-30T10:01:00Z",
    body: "Tighten margin",
    target: {
      kind: "workspace_file",
      path: "papers/sample.pdf",
      media_type: "pdf",
    },
    selector: {
      kind: "pdf_text",
      segments: [
        {
          page: 1,
          viewport: { width: 612, height: 792, rotation_deg: 0 },
          rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }],
        },
      ],
      quote: { exact: "Abstract", prefix: "", suffix: "" },
    },
  });
  assert.equal(formatThreadLocationLabel(pdfDetail), "sample.pdf (p.1)");

  const imgDetail = makeDetail({
    id: "00000003-0000-4000-8000-000000000003",
    status: "resolved",
    createdAt: "2026-11-30T10:02:00Z",
    body: "Align icon",
    target: {
      kind: "workspace_file",
      path: "assets/sample.png",
      media_type: "raster_image",
    },
    selector: {
      kind: "spatial_region",
      page: null,
      geometry: { kind: "point", x: 0.5, y: 0.5 },
      viewport: { width: 800, height: 600, rotation_deg: 0 },
    },
  });
  assert.equal(formatThreadLocationLabel(imgDetail), "sample.png");

  const diffOldDetail = makeDetail({
    id: "00000004-0000-4000-8000-000000000004",
    status: "open",
    createdAt: "2026-11-30T10:03:00Z",
    body: "Check removed guard",
    target: {
      kind: "git_diff_entry",
      new_path: "src/lib.rs",
      change_kind: "modified",
      basis: { kind: "working_tree_vs_index" },
      media_type: "text",
    },
    selector: {
      kind: "diff_range",
      side: "old",
      old_lines: { start_line: 12, end_line: 14 },
      new_lines: null,
      quote: { exact: "if ok", prefix: "", suffix: "" },
    },
  });
  assert.equal(formatThreadLocationLabel(diffOldDetail), "lib.rs:-12-14");
});

test("buildFeedbackTreeGroups returns empty when none and groups Open (expanded) + Resolved (collapsed)", () => {
  assert.deepEqual(buildFeedbackTreeGroups([]), []);

  const open1 = makeDetail({
    id: "00000001-0000-4000-8000-000000000001",
    status: "open",
    createdAt: "2026-11-30T10:05:00Z",
    body: "Second open",
    target: { kind: "workspace_file", path: "a.rs", media_type: "text" },
    selector: {
      kind: "text_range",
      lines: { start_line: 5, end_line: 5 },
      quote: { exact: "x", prefix: "", suffix: "" },
    },
  });
  const open2 = makeDetail({
    id: "00000002-0000-4000-8000-000000000002",
    status: "open",
    createdAt: "2026-11-30T10:01:00Z",
    body: "First\n   multiline\tcomment",
    target: { kind: "workspace_file", path: "b.pdf", media_type: "pdf" },
    selector: {
      kind: "spatial_region",
      page: 2,
      geometry: { kind: "point", x: 0.2, y: 0.3 },
      viewport: { width: 612, height: 792, rotation_deg: 0 },
    },
  });
  const resolved1 = makeDetail({
    id: "00000003-0000-4000-8000-000000000003",
    status: "resolved",
    createdAt: "2026-11-30T10:02:00Z",
    body: "Done",
    target: { kind: "workspace_file", path: "c.png", media_type: "raster_image" },
    selector: { kind: "whole_artifact" },
  });

  assert.equal(formatCommentPreview(open2), "First multiline comment");

  const groups = buildFeedbackTreeGroups([
    { detail: open1 },
    { detail: resolved1 },
    { detail: open2 },
  ]);

  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.label, "Open (2)");
  assert.equal(groups[0]!.expandedByDefault, true);
  assert.deepEqual(
    groups[0]!.items.map((i) => i.detail.item.id),
    [open2.item.id, open1.item.id]
  );

  assert.equal(groups[1]!.label, "Resolved (1)");
  assert.equal(groups[1]!.expandedByDefault, false);
  assert.deepEqual(
    groups[1]!.items.map((i) => i.detail.item.id),
    [resolved1.item.id]
  );
});

test("buildSendOpenFeedbackPrompt formats concise agent prompt across files", () => {
  const mdDetail = makeDetail({
    id: "11111111-0000-4000-8000-000000000001",
    status: "open",
    createdAt: "2026-11-30T10:00:00Z",
    body: "Clarify heading",
    target: {
      kind: "workspace_file",
      path: "fixtures/artifacts/sample.md",
      media_type: "markdown",
    },
    selector: {
      kind: "markdown_block",
      heading_path: ["Title"],
      block_kind: "paragraph",
      block_ordinal: 1,
      quote: { exact: "text", prefix: "", suffix: "" },
      source_lines: { start_line: 17, end_line: 17 },
    },
  });

  const pdfDetail = makeDetail({
    id: "22222222-0000-4000-8000-000000000002",
    status: "open",
    createdAt: "2026-11-30T10:01:00Z",
    body: "Fix overlapping legend",
    target: {
      kind: "workspace_file",
      path: "fixtures/artifacts/sample.pdf",
      media_type: "pdf",
    },
    selector: {
      kind: "spatial_region",
      page: 1,
      geometry: { kind: "point", x: 0.4, y: 0.5 },
      viewport: { width: 612, height: 792, rotation_deg: 0 },
    },
  });

  const summaries: FeedbackSummary[] = [
    {
      id: mdDetail.item.id,
      short_id: "11111111",
      etag: "a".repeat(64),
      status: "open",
      selector_kind: "markdown_block",
      target_summary: "fixtures/artifacts/sample.md",
      target_path: "fixtures/artifacts/sample.md",
      best_source_hint: null,
      quote_excerpt: "text",
      has_snapshot: false,
      snapshot_rel_path: null,
      first_comment: "Clarify heading",
      last_comment: null,
      comment_count: 1,
      created_at: "2026-11-30T10:00:00Z",
      updated_at: "2026-11-30T10:00:00Z",
      drift_status: null,
    },
    {
      id: pdfDetail.item.id,
      short_id: "22222222",
      etag: "b".repeat(64),
      status: "open",
      selector_kind: "spatial_region",
      target_summary: "fixtures/artifacts/sample.pdf",
      target_path: "fixtures/artifacts/sample.pdf",
      best_source_hint: null,
      quote_excerpt: null,
      has_snapshot: true,
      snapshot_rel_path: null,
      first_comment: "Fix overlapping legend",
      last_comment: null,
      comment_count: 1,
      created_at: "2026-11-30T10:01:00Z",
      updated_at: "2026-11-30T10:01:00Z",
      drift_status: null,
    },
  ];

  const detailsMap = new Map<ThreadId, FeedbackDetail>([
    [mdDetail.item.id, mdDetail],
    [pdfDetail.item.id, pdfDetail],
  ]);

  const prompt = buildSendOpenFeedbackPrompt(summaries, detailsMap);
  assert.ok(
    prompt.startsWith(
      "Please address my 2 open feedback comment(s) in this workspace (inspect full details/crops via agent-feedback list/get and mark each resolved via agent-feedback resolve <id> --reply \"...\" when fixed):"
    )
  );
  assert.match(prompt, /- \[11111111\] fixtures\/artifacts\/sample\.md:17 — Clarify heading/);
  assert.match(prompt, /- \[22222222\] fixtures\/artifacts\/sample\.pdf \(p\.1\) — Fix overlapping legend/);
});

test("resolveChatOpenCandidates prioritizes workbench.action.chat.open and IDE chat fallbacks", () => {
  const withStandard = resolveChatOpenCandidates([
    "editor.action.copy",
    "workbench.action.chat.open",
    "antigravity.focusChat",
  ]);
  assert.equal(withStandard.primaryQueryCommand, "workbench.action.chat.open");
  assert.deepEqual(withStandard.fallbackFocusCommands, ["antigravity.focusChat"]);

  const antigravityOnly = resolveChatOpenCandidates([
    "antigravity.agent.chat.focus",
    "cascade.focus",
  ]);
  assert.equal(antigravityOnly.primaryQueryCommand, null);
  assert.deepEqual(antigravityOnly.fallbackFocusCommands, [
    "cascade.focus",
    "antigravity.agent.chat.focus",
  ]);
});

test("vscode-extension package.json contributes Sidebar view, Send to Agent actions, and optional PDF viewer", () => {
  const pkgPath = path.resolve("package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    contributes: {
      viewsContainers: { activitybar: Array<{ id: string; title: string; icon: string }> };
      views: Record<string, Array<{ id: string; name: string }>>;
      customEditors: Array<{ viewType: string; priority: string }>;
      menus: Record<string, Array<{ command: string; when?: string; group?: string }>>;
    };
  };

  assert.deepEqual(pkg.contributes.viewsContainers.activitybar, [
    { id: "agentFeedback", title: "Feedback", icon: "$(comment-discussion)" },
  ]);
  assert.deepEqual(pkg.contributes.views.agentFeedback, [
    { id: "agentFeedback.threadsView", name: "Feedback Comments" },
  ]);

  const pdfEditor = pkg.contributes.customEditors.find(
    (e) => e.viewType === "agentFeedback.pdfViewer"
  );
  assert.equal(pdfEditor?.priority, "option");

  assert.ok(
    pkg.contributes.menus["editor/title"]?.some(
      (m) =>
        m.command === "agentFeedback.openPdfAnnotator" &&
        m.when === "resourceExtname == .pdf"
    )
  );
  assert.ok(
    pkg.contributes.menus["explorer/context"]?.some(
      (m) =>
        m.command === "agentFeedback.openPdfAnnotator" &&
        m.when === "resourceExtname == .pdf"
    )
  );
  assert.ok(
    pkg.contributes.menus["view/title"]?.some(
      (m) =>
        m.command === "agentFeedback.sendOpenToAgent" &&
        m.group === "navigation@1"
    )
  );
});
