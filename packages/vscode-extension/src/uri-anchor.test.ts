import test from "node:test";
import assert from "node:assert/strict";
import type { FeedbackDetail, FeedbackSummary } from "@agent-feedback/protocol";
import {
  detailToCommentTarget,
  extractQuoteFromText,
  formatOpenFeedbackForAgent,
  inferMediaTypeFromPath,
  lineSpanToRange,
  normalizeToWorkspaceRelativePath,
  parseGitUriQuery,
  rangeToLineSpan,
  resolveSafeWorkspaceAbsPath,
  uriAndRangeToAnchor,
  uriToWorkspaceRelativePath,
} from "./uri-anchor";

test("normalizeToWorkspaceRelativePath handles POSIX, Windows casing, and rejects escapes", () => {
  assert.equal(
    normalizeToWorkspaceRelativePath("/repo", "/repo/src/main.rs"),
    "src/main.rs"
  );
  assert.equal(
    normalizeToWorkspaceRelativePath("C:\\Users\\Svens\\Repo", "c:\\users\\svens\\repo\\docs\\guide.md"),
    "docs/guide.md"
  );
  assert.equal(
    normalizeToWorkspaceRelativePath("C:\\Repo", "/c:/Repo/plots/fig.png"),
    "plots/fig.png"
  );

  // Reject outside workspace, root itself, and .agent-feedback internals
  assert.equal(normalizeToWorkspaceRelativePath("/repo", "/other/src/a.rs"), null);
  assert.equal(normalizeToWorkspaceRelativePath("/repo", "/repo"), null);
  assert.equal(
    normalizeToWorkspaceRelativePath("/repo", "/repo/.agent-feedback/threads/123.json"),
    null
  );
  assert.equal(
    normalizeToWorkspaceRelativePath("/repo", "/repo/.agent-feedback"),
    null
  );
});

test("resolveSafeWorkspaceAbsPath rejects traversal and absolute escapes", () => {
  assert.equal(
    resolveSafeWorkspaceAbsPath("/repo", "src/main.rs"),
    "/repo/src/main.rs"
  );
  assert.equal(resolveSafeWorkspaceAbsPath("/repo", "../secret.txt"), null);
  assert.equal(resolveSafeWorkspaceAbsPath("/repo", "/etc/passwd"), null);
  assert.equal(resolveSafeWorkspaceAbsPath("/repo", "src\\main.rs"), null);
  assert.equal(resolveSafeWorkspaceAbsPath("/repo", "C:foo.txt"), null);
});

test("inferMediaTypeFromPath classifies all supported artifact extensions", () => {
  assert.equal(inferMediaTypeFromPath("README.md"), "markdown");
  assert.equal(inferMediaTypeFromPath("paper.qmd"), "markdown");
  assert.equal(inferMediaTypeFromPath("paper.pdf"), "pdf");
  assert.equal(inferMediaTypeFromPath("diagram.svg"), "svg");
  assert.equal(inferMediaTypeFromPath("chart.PNG"), "raster_image");
  assert.equal(inferMediaTypeFromPath("photo.webp"), "raster_image");
  assert.equal(inferMediaTypeFromPath("src/lib.rs"), "text");
});

test("rangeToLineSpan and lineSpanToRange handle collapsed, inline, multi-line, and triple-click spans", () => {
  // Collapsed cursor -> whole line (no column offsets so quote captures full line)
  assert.deepEqual(
    rangeToLineSpan({
      start: { line: 4, character: 7 },
      end: { line: 4, character: 7 },
    }),
    { start_line: 5, end_line: 5, start_col: null, end_col: null }
  );

  // Inline word selection
  assert.deepEqual(
    rangeToLineSpan({
      start: { line: 1, character: 4 },
      end: { line: 1, character: 12 },
    }),
    { start_line: 2, end_line: 2, start_col: 4, end_col: 12 }
  );

  // Triple-click whole line selection ending at col 0 of next line
  assert.deepEqual(
    rangeToLineSpan({
      start: { line: 2, character: 0 },
      end: { line: 4, character: 0 },
    }),
    { start_line: 3, end_line: 4, start_col: null, end_col: null }
  );

  // Reversed multi-line selection
  assert.deepEqual(
    rangeToLineSpan({
      start: { line: 9, character: 5 },
      end: { line: 7, character: 2 },
    }),
    { start_line: 8, end_line: 10, start_col: 2, end_col: 5 }
  );

  // Reverse mapping with document line lengths
  assert.deepEqual(
    lineSpanToRange(
      { start_line: 3, end_line: 4, start_col: null, end_col: null },
      10,
      (line0) => (line0 === 3 ? 25 : 10)
    ),
    {
      start: { line: 2, character: 0 },
      end: { line: 3, character: 25 },
    }
  );
});

test("extractQuoteFromText handles CRLF, LF, and UTF-16 columns", () => {
  const doc = "first line\r\nconst 🚀 = 42;\r\nlast line";
  // "🚀" takes 2 UTF-16 code units; "const " is length 6
  const span = { start_line: 2, end_line: 2, start_col: 6, end_col: 8 };
  const quote = extractQuoteFromText(doc, span, 8);
  assert.equal(quote.exact, "🚀");
  assert.equal(quote.prefix, "\r\nconst ");
  assert.equal(quote.suffix, " = 42;\r\n");

  const multi = extractQuoteFromText("alpha\nbeta\ngamma", {
    start_line: 1,
    end_line: 2,
    start_col: null,
    end_col: null,
  });
  assert.equal(multi.exact, "alpha\nbeta");
  assert.equal(multi.prefix, "");
  assert.equal(multi.suffix, "\ngamma");
});

test("parseGitUriQuery parses VS Code git URI query JSON", () => {
  const parsed = parseGitUriQuery(
    encodeURIComponent(JSON.stringify({ path: "/repo/src/app.ts", ref: "~" }))
  );
  assert.deepEqual(parsed, { fsPath: "/repo/src/app.ts", ref: "~" });
});

test("uriAndRangeToAnchor maps file: and git: URIs cleanly", () => {
  const docText = "fn alpha() {}\nfn beta() {}\n";

  // 1. file: text file
  const fileAnchor = uriAndRangeToAnchor({
    uri: { scheme: "file", path: "/repo/src/lib.rs", fsPath: "/repo/src/lib.rs" },
    workspaceRoot: "/repo",
    range: { start: { line: 1, character: 3 }, end: { line: 1, character: 7 } },
    documentText: docText,
  });
  assert.ok(fileAnchor);
  assert.deepEqual(fileAnchor.target, {
    kind: "workspace_file",
    path: "src/lib.rs",
    media_type: "text",
  });
  assert.equal(fileAnchor.selector.kind, "text_range");
  if (fileAnchor.selector.kind === "text_range") {
    assert.deepEqual(fileAnchor.selector.lines, {
      start_line: 2,
      end_line: 2,
      start_col: 3,
      end_col: 7,
    });
    assert.equal(fileAnchor.selector.quote.exact, "beta");
  }

  // 2. git: working tree vs index left pane (ref: "~")
  const oldDiffUri = {
    scheme: "git",
    path: "/repo/src/lib.rs",
    query: JSON.stringify({ path: "/repo/src/lib.rs", ref: "~" }),
  };
  const oldAnchor = uriAndRangeToAnchor({
    uri: oldDiffUri,
    workspaceRoot: "/repo",
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    documentText: docText,
  });
  assert.ok(oldAnchor);
  assert.equal(oldAnchor.target.kind, "git_diff_entry");
  if (oldAnchor.target.kind === "git_diff_entry") {
    assert.deepEqual(oldAnchor.target.basis, { kind: "working_tree_vs_index" });
  }
  assert.equal(oldAnchor.selector.kind, "diff_range");
  if (oldAnchor.selector.kind === "diff_range") {
    assert.equal(oldAnchor.selector.side, "old");
    assert.deepEqual(oldAnchor.selector.old_lines, {
      start_line: 1,
      end_line: 1,
      start_col: null,
      end_col: null,
    });
    assert.equal(oldAnchor.selector.new_lines, null);
    assert.equal(oldAnchor.selector.quote.exact, "fn alpha() {}");
  }

  // 3. git: staged vs head right pane (ref: "")
  const stagedNewAnchor = uriAndRangeToAnchor({
    uri: {
      scheme: "git",
      path: "/repo/src/lib.rs",
      query: JSON.stringify({ path: "/repo/src/lib.rs", ref: "" }),
    },
    workspaceRoot: "/repo",
    range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
    documentText: docText,
    diffContext: { isOriginalSide: false, headOid: "abc1234" },
  });
  assert.ok(stagedNewAnchor);
  if (stagedNewAnchor.target.kind === "git_diff_entry") {
    assert.deepEqual(stagedNewAnchor.target.basis, {
      kind: "staged_vs_head",
      head_oid: "abc1234",
    });
  }
  if (stagedNewAnchor.selector.kind === "diff_range") {
    assert.equal(stagedNewAnchor.selector.side, "new");
    assert.equal(stagedNewAnchor.selector.old_lines, null);
    assert.equal(stagedNewAnchor.selector.new_lines?.start_line, 2);
  }

  // 4. Reject .agent-feedback/ internal files
  assert.equal(
    uriToWorkspaceRelativePath(
      {
        scheme: "file",
        path: "/repo/.agent-feedback/threads/a.json",
        fsPath: "/repo/.agent-feedback/threads/a.json",
      },
      "/repo"
    ),
    null
  );
});

test("detailToCommentTarget tracks shifted lines and skips spatial/pdf selectors", () => {
  const shiftedDetail: FeedbackDetail = {
    etag: "a".repeat(64),
    item: {
      schema_version: 1,
      id: "00000000-0000-4000-8000-000000000001",
      status: "open",
      anchor: {
        target: {
          kind: "workspace_file",
          path: "src/main.rs",
          media_type: "text",
        },
        selector: {
          kind: "text_range",
          lines: { start_line: 5, end_line: 5 },
          quote: { exact: "let x = 1;", prefix: "", suffix: "" },
        },
      },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      comments: [
        {
          id: "00000000-0000-4000-8000-000000000002",
          author: "user",
          body: "Rename x",
          created_at: "2026-01-01T00:00:00Z",
        },
      ],
    },
    resolution: {
      status: { kind: "shifted" },
      confidence: "high",
      resolved_selector: {
        kind: "text_range",
        lines: { start_line: 12, end_line: 12 },
        quote: { exact: "let x = 1;", prefix: "", suffix: "" },
      },
    },
  };

  assert.deepEqual(detailToCommentTarget(shiftedDetail, "/repo"), {
    scheme: "file",
    fsPath: "/repo/src/main.rs",
    span: { start_line: 12, end_line: 12 },
  });

  // DiffRange old side -> git URI with ref "~"
  const diffDetail: FeedbackDetail = {
    ...shiftedDetail,
    resolution: null,
    item: {
      ...shiftedDetail.item,
      anchor: {
        target: {
          kind: "git_diff_entry",
          new_path: "src/main.rs",
          change_kind: "modified",
          basis: { kind: "working_tree_vs_index" },
          media_type: "text",
        },
        selector: {
          kind: "diff_range",
          side: "old",
          old_lines: { start_line: 3, end_line: 4 },
          new_lines: null,
          quote: { exact: "old", prefix: "", suffix: "" },
        },
      },
    },
  };

  const diffTarget = detailToCommentTarget(diffDetail, "/repo");
  assert.deepEqual(diffTarget, {
    scheme: "git",
    fsPath: "/repo/src/main.rs",
    gitQuery: JSON.stringify({ path: "/repo/src/main.rs", ref: "~" }),
    span: { start_line: 3, end_line: 4 },
  });

  // SpatialRegion is handled by custom editor, not CommentController
  const spatialDetail: FeedbackDetail = {
    ...shiftedDetail,
    resolution: null,
    item: {
      ...shiftedDetail.item,
      anchor: {
        target: {
          kind: "workspace_file",
          path: "fig.png",
          media_type: "raster_image",
        },
        selector: {
          kind: "spatial_region",
          geometry: { kind: "point", x: 0.5, y: 0.5 },
          viewport: { width: 800, height: 600, rotation_deg: 0 },
        },
      },
    },
  };
  assert.equal(detailToCommentTarget(spatialDetail, "/repo"), null);

  // MarkdownBlock with source_lines -> file target at source_lines
  const mdDetail: FeedbackDetail = {
    ...shiftedDetail,
    resolution: null,
    item: {
      ...shiftedDetail.item,
      anchor: {
        target: {
          kind: "workspace_file",
          path: "docs/README.md",
          media_type: "markdown",
        },
        selector: {
          kind: "markdown_block",
          heading_path: ["Intro"],
          block_kind: "paragraph",
          block_ordinal: 0,
          quote: { exact: "Hello world", prefix: "", suffix: "" },
          source_lines: { start_line: 14, end_line: 16 },
        },
      },
    },
  };
  assert.deepEqual(detailToCommentTarget(mdDetail, "/repo"), {
    scheme: "file",
    fsPath: "/repo/docs/README.md",
    span: { start_line: 14, end_line: 16 },
  });

  // WholeArtifact -> file target with span: null
  const wholeDetail: FeedbackDetail = {
    ...shiftedDetail,
    resolution: null,
    item: {
      ...shiftedDetail.item,
      anchor: {
        target: {
          kind: "workspace_file",
          path: "src/main.rs",
          media_type: "text",
        },
        selector: { kind: "whole_artifact" },
      },
    },
  };
  assert.deepEqual(detailToCommentTarget(wholeDetail, "/repo"), {
    scheme: "file",
    fsPath: "/repo/src/main.rs",
    span: null,
  });

  // DiffRange new side on WorkingTreeVsIndex -> file URI
  const diffNewDetail: FeedbackDetail = {
    ...shiftedDetail,
    resolution: null,
    item: {
      ...shiftedDetail.item,
      anchor: {
        target: {
          kind: "git_diff_entry",
          new_path: "src/main.rs",
          change_kind: "modified",
          basis: { kind: "working_tree_vs_index" },
          media_type: "text",
        },
        selector: {
          kind: "diff_range",
          side: "new",
          old_lines: null,
          new_lines: { start_line: 20, end_line: 22 },
          quote: { exact: "new", prefix: "", suffix: "" },
        },
      },
    },
  };
  assert.deepEqual(detailToCommentTarget(diffNewDetail, "/repo"), {
    scheme: "file",
    fsPath: "/repo/src/main.rs",
    span: { start_line: 20, end_line: 22 },
  });
});

test("formatOpenFeedbackForAgent formats concise handoff prompt", () => {
  const items: FeedbackSummary[] = [
    {
      id: "00000000-0000-4000-8000-000000000001",
      short_id: "00000000",
      etag: "b".repeat(64),
      status: "open",
      selector_kind: "spatial_region",
      target_summary: "paper.pdf",
      target_path: "paper.pdf",
      best_source_hint: {
        path: "sections/intro.tex",
        lines: { start_line: 42, end_line: 45 },
        confidence: "deterministic",
        resolver: "synctex",
      },
      quote_excerpt: null,
      has_snapshot: true,
      snapshot_rel_path: ".agent-feedback/blobs/" + "c".repeat(64) + ".png",
      first_comment: "Fix overlapping axis label",
      last_comment: null,
      comment_count: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      drift_status: null,
    },
  ];

  const text = formatOpenFeedbackForAgent("demo-repo", items);
  assert.match(text, /\[00000000\]/);
  assert.match(text, /sections\/intro\.tex:42-45/);
  assert.match(text, /\.agent-feedback\/blobs\/c{64}\.png/);
  assert.match(text, /Fix overlapping axis label/);
});
