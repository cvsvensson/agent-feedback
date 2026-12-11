import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type {
  CommentMessage,
  FeedbackDetail,
  ThreadId,
} from "@agent-feedback/protocol";
import {
  buildFeedbackTreeGroups,
  formatCommentPreview,
  formatThreadLocationLabel,
  resolvedSectionThreads,
  resolveThreadReviewPosition,
  stepReviewThread,
} from "./feedback-view-model";
import { deleteThreads } from "./incoming";

function makeDetail(partial: {
  id: ThreadId;
  status: "open" | "resolved";
  awaitingReview?: boolean;
  createdAt: string;
  updatedAt?: string;
  body: string;
  comments?: CommentMessage[];
  target: FeedbackDetail["item"]["anchor"]["target"];
  selector: FeedbackDetail["item"]["anchor"]["selector"];
}): FeedbackDetail {
  return {
    etag: "a".repeat(64),
    resolution: null,
    item: {
      schema_version: 1,
      id: partial.id,
      status: partial.status,
      awaiting_review: partial.awaitingReview,
      anchor: {
        target: partial.target,
        selector: partial.selector,
      },
      source_hints: [],
      created_at: partial.createdAt,
      updated_at: partial.updatedAt ?? partial.createdAt,
      comments: partial.comments ?? [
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

test("buildFeedbackTreeGroups sorts Open asc by created_at, To review asc, and Resolved desc by updated_at", () => {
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

  const resolvedOldest = makeDetail({
    id: "00000003-0000-4000-8000-000000000003",
    status: "resolved",
    createdAt: "2026-11-30T09:00:00Z",
    updatedAt: "2026-11-30T10:02:00Z",
    body: "Oldest resolved",
    target: { kind: "workspace_file", path: "c.png", media_type: "raster_image" },
    selector: { kind: "whole_artifact" },
  });
  const resolvedMiddle = makeDetail({
    id: "00000004-0000-4000-8000-000000000004",
    status: "resolved",
    createdAt: "2026-11-30T08:00:00Z",
    updatedAt: "2026-11-30T10:15:00.250Z",
    body: "Middle resolved",
    target: { kind: "workspace_file", path: "d.rs", media_type: "text" },
    selector: { kind: "whole_artifact" },
  });
  const resolvedNewest = makeDetail({
    id: "00000005-0000-4000-8000-000000000005",
    status: "resolved",
    createdAt: "2026-11-30T07:00:00Z",
    updatedAt: "2026-11-30T10:15:01Z",
    body: "Newest resolved",
    target: { kind: "workspace_file", path: "e.pdf", media_type: "pdf" },
    selector: { kind: "whole_artifact" },
  });
  const toReview = makeDetail({
    id: "00000006-0000-4000-8000-000000000006",
    status: "resolved",
    awaitingReview: true,
    createdAt: "2026-11-30T06:00:00Z",
    updatedAt: "2026-11-30T10:20:00Z",
    body: "Agent resolved",
    target: { kind: "workspace_file", path: "f.rs", media_type: "text" },
    selector: { kind: "whole_artifact" },
  });

  assert.equal(formatCommentPreview(open2), "First multiline comment");

  const groups = buildFeedbackTreeGroups([
    { detail: open1 },
    { detail: resolvedOldest },
    { detail: open2 },
    { detail: resolvedMiddle },
    { detail: resolvedNewest },
    { detail: toReview },
  ]);

  assert.deepEqual(
    groups.map((g) => g.label),
    ["Open (2)", "To review (1)", "Resolved (3)"]
  );
  assert.equal(groups[0]!.expandedByDefault, true);
  assert.deepEqual(
    groups[0]!.items.map((i) => i.detail.item.id),
    [open2.item.id, open1.item.id]
  );

  assert.equal(groups[1]!.expandedByDefault, true);
  assert.deepEqual(
    groups[1]!.items.map((i) => i.detail.item.id),
    [toReview.item.id]
  );

  assert.equal(groups[2]!.expandedByDefault, false);
  assert.deepEqual(
    groups[2]!.items.map((i) => i.detail.item.id),
    [resolvedNewest.item.id, resolvedMiddle.item.id, resolvedOldest.item.id]
  );
});

test("formatCommentPreview front-loads '↳ Agent: ' when latest reply is from agent", () => {
  const withAgentReply = makeDetail({
    id: "10000001-0000-4000-8000-000000000001",
    status: "resolved",
    createdAt: "2026-11-30T10:00:00Z",
    updatedAt: "2026-11-30T10:05:00Z",
    body: "Legend overlaps the curve",
    comments: [
      {
        id: "m1",
        author: "user",
        body: "The legend overlaps the validation curve near epoch 40",
        created_at: "2026-11-30T10:00:00Z",
      },
      {
        id: "m2",
        author: "agent",
        body: "Moved legend to lower right\nwith extra padding",
        created_at: "2026-11-30T10:05:00Z",
      },
    ],
    target: { kind: "workspace_file", path: "loss.png", media_type: "raster_image" },
    selector: { kind: "whole_artifact" },
  });

  assert.equal(
    formatCommentPreview(withAgentReply),
    "↳ Agent: Moved legend to lower right with extra padding"
  );
  assert.equal(
    formatCommentPreview(withAgentReply, 24),
    "↳ Agent: Moved legend..."
  );

  const reopenedByUser = makeDetail({
    id: "10000002-0000-4000-8000-000000000002",
    status: "open",
    createdAt: "2026-11-30T10:00:00Z",
    updatedAt: "2026-11-30T10:06:00Z",
    body: "Axis clipped",
    comments: [
      {
        id: "m1",
        author: "user",
        body: "Axis clipped",
        created_at: "2026-11-30T10:00:00Z",
      },
      {
        id: "m2",
        author: "agent",
        body: "Widened xlim",
        created_at: "2026-11-30T10:04:00Z",
      },
      {
        id: "m3",
        author: "user",
        body: "Still clipped on right",
        created_at: "2026-11-30T10:06:00Z",
      },
    ],
    target: { kind: "workspace_file", path: "paper.pdf", media_type: "pdf" },
    selector: { kind: "whole_artifact" },
  });

  assert.equal(formatCommentPreview(reopenedByUser), "Still clipped on right");
});

test("stepReviewThread steps and wraps across mixed open/resolved & multi-file threads", () => {
  assert.deepEqual(
    stepReviewThread([], { direction: "next" }),
    { target: null, index: 0, total: 0, list: [], pinned: null }
  );

  const openCode = makeDetail({
    id: "00000001-0000-4000-8000-000000000001",
    status: "open",
    createdAt: "2026-11-30T10:00:00Z",
    body: "Open 1",
    target: { kind: "workspace_file", path: "src/main.rs", media_type: "text" },
    selector: {
      kind: "text_range",
      lines: { start_line: 10, end_line: 10 },
      quote: { exact: "x", prefix: "", suffix: "" },
    },
  });
  const openMd = makeDetail({
    id: "00000002-0000-4000-8000-000000000002",
    status: "open",
    createdAt: "2026-11-30T10:01:00Z",
    body: "Open 2",
    target: { kind: "workspace_file", path: "README.md", media_type: "markdown" },
    selector: { kind: "whole_artifact" },
  });

  const resImg = makeDetail({
    id: "00000003-0000-4000-8000-000000000003",
    status: "resolved",
    createdAt: "2026-11-30T09:00:00Z",
    updatedAt: "2026-11-30T10:40:00Z",
    body: "Resolved 1 (img)",
    target: { kind: "workspace_file", path: "fig.png", media_type: "raster_image" },
    selector: { kind: "whole_artifact" },
  });
  const resPy = makeDetail({
    id: "00000004-0000-4000-8000-000000000004",
    status: "resolved",
    createdAt: "2026-11-30T09:01:00Z",
    updatedAt: "2026-11-30T10:30:00Z",
    body: "Resolved 2 (py)",
    target: { kind: "workspace_file", path: "model.py", media_type: "text" },
    selector: {
      kind: "text_range",
      lines: { start_line: 42, end_line: 42 },
      quote: { exact: "y", prefix: "", suffix: "" },
    },
  });
  const resPdf3 = makeDetail({
    id: "00000005-0000-4000-8000-000000000005",
    status: "resolved",
    createdAt: "2026-11-30T09:02:00Z",
    updatedAt: "2026-11-30T10:20:00Z",
    body: "Resolved 3 (pdf p3)",
    target: { kind: "workspace_file", path: "paper.pdf", media_type: "pdf" },
    selector: { kind: "whole_artifact" },
  });
  const resPdf6 = makeDetail({
    id: "00000006-0000-4000-8000-000000000006",
    status: "resolved",
    createdAt: "2026-11-30T09:03:00Z",
    updatedAt: "2026-11-30T10:10:00Z",
    body: "Resolved 4 (pdf p6)",
    target: { kind: "workspace_file", path: "paper.pdf", media_type: "pdf" },
    selector: { kind: "whole_artifact" },
  });

  const mixed = [
    { detail: openMd },
    { detail: resPdf6 },
    { detail: openCode },
    { detail: resImg },
    { detail: resPdf3 },
    { detail: resPy },
  ];

  // 1. Fresh start with open threads present picks first/last open thread
  const startNext = stepReviewThread(mixed, { direction: "next" });
  assert.equal(startNext.target?.detail.item.id, openCode.item.id);
  assert.equal(startNext.index, 1);
  assert.equal(startNext.total, 2);

  const startPrev = stepReviewThread(mixed, { direction: "prev" });
  assert.equal(startPrev.target?.detail.item.id, openMd.item.id);
  assert.equal(startPrev.index, 2);
  assert.equal(startPrev.total, 2);

  // 2. Wrap within open threads
  const openWrap = stepReviewThread(mixed, {
    direction: "next",
    currentThreadId: openMd.item.id,
  });
  assert.equal(openWrap.target?.detail.item.id, openCode.item.id);
  assert.equal(openWrap.index, 1);
  assert.equal(openWrap.total, 2);

  // 3. Stepping across 4 resolved comments in order (1/4 -> 2/4 -> 3/4 -> 4/4 -> 1/4)
  const r1 = resolveThreadReviewPosition(mixed, resImg.item.id);
  assert.equal(r1.index, 1);
  assert.equal(r1.total, 4);

  const step2 = stepReviewThread(mixed, {
    direction: "next",
    currentThreadId: resImg.item.id,
  });
  assert.equal(step2.target?.detail.item.id, resPy.item.id);
  assert.equal(step2.index, 2);
  assert.equal(step2.total, 4);

  const step3 = stepReviewThread(mixed, {
    direction: "next",
    currentThreadId: resPy.item.id,
    pinned: step2.pinned,
  });
  assert.equal(step3.target?.detail.item.id, resPdf3.item.id);
  assert.equal(step3.index, 3);
  assert.equal(step3.total, 4);

  // Simulate user reopening comment 3/4 mid-walkthrough!
  const reopenedResPdf3: FeedbackDetail = {
    ...resPdf3,
    item: { ...resPdf3.item, status: "open" },
  };
  const mixedAfterReopen = mixed.map((m) =>
    m.detail.item.id === resPdf3.item.id ? { detail: reopenedResPdf3 } : m
  );
  const step4 = stepReviewThread(mixedAfterReopen, {
    direction: "next",
    currentThreadId: resPdf3.item.id,
    pinned: step3.pinned,
  });
  assert.equal(step4.target?.detail.item.id, resPdf6.item.id);
  assert.equal(step4.index, 4);
  assert.equal(step4.total, 4);

  // Wrap prev from 1/4 -> 4/4
  const wrapPrev = stepReviewThread(mixed, {
    direction: "prev",
    currentThreadId: resImg.item.id,
  });
  assert.equal(wrapPrev.target?.detail.item.id, resPdf6.item.id);
  assert.equal(wrapPrev.index, 4);
  assert.equal(wrapPrev.total, 4);

  // 4. Fresh start when 0 open threads starts at resolved 1/4
  const resolvedOnly = [
    { detail: resPdf6 },
    { detail: resImg },
    { detail: resPdf3 },
    { detail: resPy },
  ];
  const resolvedStart = stepReviewThread(resolvedOnly, { direction: "next" });
  assert.equal(resolvedStart.target?.detail.item.id, resImg.item.id);
  assert.equal(resolvedStart.index, 1);
  assert.equal(resolvedStart.total, 4);
});

test("stepReviewThread walks To review threads and keeps the walkthrough after Accept/Reopen", () => {
  const make = (n: number, path: string, awaitingReview: boolean) =>
    makeDetail({
      id: `0000000${n}-0000-4000-8000-00000000000${n}`,
      status: awaitingReview ? "resolved" : "open",
      awaitingReview,
      createdAt: `2026-11-30T10:0${n}:00Z`,
      body: `Comment ${n}`,
      target: { kind: "workspace_file", path, media_type: "text" },
      selector: { kind: "whole_artifact" },
    });
  const open = make(1, "a.rs", false);
  const r1 = make(2, "a.rs", true);
  const r2 = make(3, "paper.pdf", true);
  const r3 = make(4, "a.rs", true);
  const entries = [r3, open, r2, r1].map((detail) => ({ detail }));

  // Stepping from a To review thread stays among To review threads.
  const s1 = stepReviewThread(entries, {
    direction: "next",
    currentThreadId: r1.item.id,
  });
  assert.equal(s1.target?.detail.item.id, r2.item.id);
  assert.equal(s1.index, 2);
  assert.equal(s1.total, 3);

  // After accepting r2 (now plain resolved), the next step is r3, still k/3.
  const accepted: FeedbackDetail = {
    ...r2,
    item: { ...r2.item, awaiting_review: false },
  };
  const afterAccept = entries.map((e) =>
    e.detail.item.id === r2.item.id ? { detail: accepted } : e
  );
  const s2 = stepReviewThread(afterAccept, {
    direction: "next",
    currentThreadId: r2.item.id,
    pinned: s1.pinned,
  });
  assert.equal(s2.target?.detail.item.id, r3.item.id);
  assert.equal(s2.index, 3);
  assert.equal(s2.total, 3);

  // With nothing open, a fresh step starts in To review.
  const reviewOnly = entries.filter((e) => e.detail.item.id !== open.item.id);
  const fresh = stepReviewThread(reviewOnly, { direction: "next" });
  assert.equal(fresh.target?.detail.item.id, r1.item.id);
  assert.equal(fresh.total, 3);
});

test("a To review walkthrough reaches threads that come up for review after it began", () => {
  const make = (n: number, awaitingReview: boolean) =>
    makeDetail({
      id: `0000000${n}-0000-4000-8000-00000000000${n}`,
      status: awaitingReview ? "resolved" : "open",
      awaitingReview,
      createdAt: `2026-11-30T10:0${n}:00Z`,
      body: `Comment ${n}`,
      target: { kind: "workspace_file", path: "a.rs", media_type: "text" },
      selector: { kind: "whole_artifact" },
    });
  const accept = (d: FeedbackDetail): FeedbackDetail => ({
    ...d,
    item: { ...d.item, awaiting_review: false },
  });
  const [r1, r2, r3, r4] = [make(1, true), make(2, true), make(3, false), make(4, false)];

  // Walk r1 -> r2, accepting both.
  const s1 = stepReviewThread([r1, r2, r3, r4].map((detail) => ({ detail })), {
    direction: "next",
    currentThreadId: r1.item.id,
  });
  assert.equal(s1.target?.detail.item.id, r2.item.id);

  // The agent then resolves r4 and r3; they join the walkthrough after r2.
  const later = [accept(r1), accept(r2), make(3, true), make(4, true)].map(
    (detail) => ({ detail })
  );
  const pos = resolveThreadReviewPosition(later, r2.item.id, s1.pinned);
  assert.deepEqual([pos.index, pos.total], [2, 4]);
  const s2 = stepReviewThread(later, {
    direction: "next",
    currentThreadId: r2.item.id,
    pinned: s1.pinned,
  });
  assert.equal(s2.target?.detail.item.id, r3.item.id);
  const s3 = stepReviewThread(later, {
    direction: "next",
    currentThreadId: r3.item.id,
    pinned: s2.pinned,
  });
  assert.equal(s3.target?.detail.item.id, r4.item.id);
});

test("vscode-extension package.json contributes clipboard-first menus, Save-only composer, and stepping buttons/keybindings", () => {
  const pkgPath = path.resolve("package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    contributes: {
      viewsContainers: { activitybar: Array<{ id: string; title: string; icon: string }> };
      views: Record<string, Array<{ id: string; name: string }>>;
      customEditors: Array<{ viewType: string; priority: string }>;
      menus: Record<string, Array<{ command: string; when?: string; group?: string }>>;
      keybindings: Array<{ command: string; key: string; when?: string }>;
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
        m.command === "agentFeedback.openInAgentFeedback" &&
        m.when === "resourceExtname == .pdf && activeCustomEditorId != agentFeedback.pdfViewer"
    )
  );
  assert.ok(
    pkg.contributes.menus["explorer/context"]?.some(
      (m) =>
        m.command === "agentFeedback.openInAgentFeedback" &&
        m.when === "resourceExtname == .pdf"
    )
  );

  // Open (N) group row copies the open comments
  assert.ok(
    pkg.contributes.menus["view/item/context"]?.some(
      (m) =>
        m.command === "agentFeedback.copyOpenForAgent" &&
        m.when?.includes("groupOpen")
    )
  );
  assert.ok(
    pkg.contributes.menus["view/item/context"]?.some(
      (m) =>
        m.command === "agentFeedback.copyThreadInstructions" &&
        m.when === "view == agentFeedback.threadsView && viewItem == openThread"
    )
  );

  // Editor title bar Copy Open in File button when the active file has open comments
  assert.ok(
    pkg.contributes.menus["editor/title"]?.some(
      (m) =>
        m.command === "agentFeedback.copyFileOpenForAgent" &&
        m.when?.includes("agentFeedback.activeFileHasOpenComments")
    )
  );

  // Native composer Save + Cancel (no Save & Copy)
  assert.ok(
    pkg.contributes.menus["comments/commentThread/context"]?.some(
      (m) =>
        m.command === "agentFeedback.submitComment" &&
        m.when === "commentController == agent-feedback" &&
        m.group === "inline@1"
    )
  );
  assert.equal(
    pkg.contributes.menus["comments/commentThread/context"]?.some(
      (m) => m.command === "agentFeedback.submitAndCopyComment"
    ),
    false
  );
  assert.ok(
    pkg.contributes.menus["comments/commentThread/context"]?.some(
      (m) =>
        m.command === "agentFeedback.cancelComment" &&
        m.group === "inline@2"
    )
  );

  // Native thread header stepping + copy buttons
  assert.ok(
    pkg.contributes.menus["comments/commentThread/title"]?.some(
      (m) =>
        m.command === "agentFeedback.prevThread" &&
        m.when === "commentController == agent-feedback"
    )
  );
  assert.ok(
    pkg.contributes.menus["comments/commentThread/title"]?.some(
      (m) =>
        m.command === "agentFeedback.nextThread" &&
        m.when === "commentController == agent-feedback"
    )
  );
  assert.ok(
    pkg.contributes.menus["comments/commentThread/title"]?.some(
      (m) =>
        m.command === "agentFeedback.copyThreadInstructions" &&
        m.when?.includes("commentController == agent-feedback")
    )
  );

  // Keybindings alt+[ and alt+]
  assert.ok(
    pkg.contributes.keybindings.some(
      (k) => k.command === "agentFeedback.prevThread" && k.key === "alt+["
    )
  );
  assert.ok(
    pkg.contributes.keybindings.some(
      (k) => k.command === "agentFeedback.nextThread" && k.key === "alt+]"
    )
  );
});

test("Incoming threads form a first section, grouped per PDF, and stepping stays inside it", () => {
  const pdf = (id: string, file: string, createdAt: string) => {
    const detail = makeDetail({
      id,
      status: "open",
      createdAt,
      body: "note",
      target: { kind: "workspace_file", path: file, media_type: "pdf" },
      selector: { kind: "whole_artifact" },
    });
    detail.item.origin = { kind: "pdf_annotation", author: "Ana" };
    detail.item.incoming = true;
    return { detail };
  };
  const own = {
    detail: makeDetail({
      id: "00000014-0000-4000-8000-000000000014",
      status: "open",
      createdAt: "2026-11-30T08:00:00Z",
      body: "mine",
      target: { kind: "workspace_file", path: "src/a.rs", media_type: "text" },
      selector: { kind: "whole_artifact" },
    }),
  };
  const b = pdf("00000012-0000-4000-8000-000000000012", "docs/paper.pdf", "2026-11-30T10:00:00Z");
  const a = pdf("00000011-0000-4000-8000-000000000011", "docs/paper.pdf", "2026-11-30T09:30:00Z");
  const other = pdf("00000015-0000-4000-8000-000000000015", "zeta.pdf", "2026-11-30T07:00:00Z");

  const groups = buildFeedbackTreeGroups([b, own, other, a]);
  assert.deepEqual(
    groups.map((g) => g.label),
    ["Incoming (3)", "Open (1)", "To review (0)", "Resolved (0)"]
  );
  assert.deepEqual(
    groups[0]!.sources!.map((s) => [s.label, s.items.map((e) => e.detail.item.id)]),
    [
      ["paper.pdf", [a.detail.item.id, b.detail.item.id]],
      ["zeta.pdf", [other.detail.item.id]],
    ]
  );
  assert.equal(buildFeedbackTreeGroups([own])[0]!.section, "open");

  const step = stepReviewThread([b, own, other, a], {
    direction: "next",
    currentThreadId: b.detail.item.id,
  });
  assert.equal(step.target?.detail.item.id, other.detail.item.id);
  assert.equal(step.total, 3);
});

test("Clearing Resolved deletes only accepted resolved threads, and a changed one does not stop the rest", async () => {
  const thread = (n: number, status: "open" | "resolved", awaitingReview = false) => ({
    detail: makeDetail({
      id: `0000002${n}-0000-4000-8000-00000000002${n}`,
      status,
      awaitingReview,
      createdAt: `2026-11-30T10:0${n}:00Z`,
      body: "note",
      target: { kind: "workspace_file", path: "src/a.rs", media_type: "text" },
      selector: { kind: "whole_artifact" },
    }),
  });
  const open = thread(1, "open");
  const review = thread(2, "resolved", true);
  const changed = thread(3, "resolved");
  const accepted = thread(4, "resolved");
  const incoming = thread(5, "resolved");
  incoming.detail.item.incoming = true;

  const deleted: string[] = [];
  const request = async (_method: "feedback.delete", params: unknown) => {
    const { id } = params as { id: string };
    if (id === changed.detail.item.id) {
      throw Object.assign(new Error("etag conflict"), { code: "etag_conflict" });
    }
    deleted.push(id);
  };
  const selected = resolvedSectionThreads([open, review, changed, accepted, incoming]);
  const result = await deleteThreads(
    request,
    selected.map((t) => ({ id: t.detail.item.id, expected_etag: t.detail.etag }))
  );
  assert.deepEqual(deleted, [accepted.detail.item.id]);
  assert.deepEqual(result.skipped, [changed.detail.item.id]);
});