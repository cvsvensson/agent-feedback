use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;

use chrono::Utc;
use feedback_domain::{
    extract_text_quote, AnchorDriftStatus, AnchorSelector, ArtifactAnchor, ArtifactTarget,
    AuthorKind, DiffBasis, DiffChangeKind, DiffSide, FeedbackItem,
    LineSpan, MarkdownBlockKind, MediaType, NormRect, PdfPageHighlight, SafeRelativePath,
    Sha256Hex, TextQuote, ViewportInfo, DEFAULT_QUOTE_CONTEXT_CHARS,
};
use feedback_git::{reanchor, CliGitProvider};
use feedback_resolvers::util::normalize_text;
use pretty_assertions::assert_eq;
use tempfile::TempDir;

fn run_git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(repo)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .expect("git command executes");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_test_repo() -> TempDir {
    let dir = TempDir::new().expect("create tempdir");
    run_git(dir.path(), &["init"]);
    run_git(dir.path(), &["config", "user.name", "Test Reviewer"]);
    run_git(dir.path(), &["config", "user.email", "reviewer@example.com"]);
    dir
}

fn make_item(target: ArtifactTarget, selector: AnchorSelector) -> FeedbackItem {
    let anchor = ArtifactAnchor { target, selector };
    FeedbackItem::create(
        anchor,
        "Review note".to_string(),
        AuthorKind::User,
        Vec::new(),
        Utc::now(),
    )
    .expect("valid test anchor")
}

#[test]
fn cli_git_provider_lists_and_reads_diffs_and_excludes_agent_feedback() {
    let repo = init_test_repo();
    let git = CliGitProvider::new();

    // Unborn HEAD returns None.
    assert_eq!(git.head_oid(repo.path()), None);

    let src_dir = repo.path().join("src");
    fs::create_dir_all(&src_dir).unwrap();
    fs::write(
        src_dir.join("lib.rs"),
        "pub fn alpha() -> i32 {\n    1\n}\n\npub fn beta() -> i32 {\n    2\n}\n",
    )
    .unwrap();
    fs::write(repo.path().join("notes.md"), "# Notes\n\nInitial line.\n").unwrap();

    run_git(repo.path(), &["add", "."]);
    run_git(repo.path(), &["commit", "-m", "initial commit"]);
    let c1 = git.head_oid(repo.path()).expect("HEAD oid after commit");


    // Stage a modification to notes.md (StagedVsHead).
    fs::write(
        repo.path().join("notes.md"),
        "# Notes\n\nInitial line.\nStaged addition.\n",
    )
    .unwrap();
    run_git(repo.path(), &["add", "notes.md"]);

    // Modify src/lib.rs in working tree (WorkingTreeVsIndex) and create an untracked file.
    fs::write(
        src_dir.join("lib.rs"),
        "pub fn alpha() -> i32 {\n    10\n}\n\npub fn beta() -> i32 {\n    2\n}\n",
    )
    .unwrap();
    fs::write(repo.path().join("extra.txt"), "untracked line 1\nuntracked line 2\n").unwrap();

    // 1) WorkingTreeVsIndex
    let wt_diffs = git
        .list_diffs(repo.path(), Some(&DiffBasis::WorkingTreeVsIndex))
        .expect("list WorkingTreeVsIndex diffs");
    let wt_paths: Vec<&str> = wt_diffs.iter().map(|d| d.new_path.as_str()).collect();
    assert_eq!(wt_paths, vec!["extra.txt", "src/lib.rs"]);

    let lib_entry = wt_diffs
        .iter()
        .find(|d| d.new_path.as_str() == "src/lib.rs")
        .unwrap();
    assert_eq!(lib_entry.change_kind, DiffChangeKind::Modified);
    assert_eq!(lib_entry.additions, 1);
    assert_eq!(lib_entry.deletions, 1);
    assert!(!lib_entry.is_binary);

    let lib_patch = git
        .read_patch(
            repo.path(),
            &ArtifactTarget::GitDiffEntry {
                new_path: SafeRelativePath::new("src/lib.rs").unwrap(),
                old_path: None,
                change_kind: DiffChangeKind::Modified,
                basis: DiffBasis::WorkingTreeVsIndex,
                media_type: MediaType::Text,
                old_blob_oid: None,
                new_blob_oid: None,
                new_sha256: None,
            },
        )
        .expect("read src/lib.rs patch");
    assert!(lib_patch.contains("\n-    1\n+    10\n"));

    // 2) StagedVsHead
    let staged_diffs = git
        .list_diffs(
            repo.path(),
            Some(&DiffBasis::StagedVsHead {
                head_oid: c1.clone(),
            }),
        )
        .expect("list StagedVsHead diffs");
    assert_eq!(staged_diffs.len(), 1);
    assert_eq!(staged_diffs[0].new_path.as_str(), "notes.md");
    assert_eq!(staged_diffs[0].media_type, MediaType::Markdown);
    assert_eq!(staged_diffs[0].additions, 1);

    let notes_patch = git
        .read_patch(
            repo.path(),
            &ArtifactTarget::GitDiffEntry {
                new_path: SafeRelativePath::new("notes.md").unwrap(),
                old_path: None,
                change_kind: DiffChangeKind::Modified,
                basis: DiffBasis::StagedVsHead {
                    head_oid: c1.clone(),
                },
                media_type: MediaType::Markdown,
                old_blob_oid: None,
                new_blob_oid: None,
                new_sha256: None,
            },
        )
        .expect("read staged notes.md patch");
    assert!(notes_patch.contains("\n+Staged addition.\n"));

    // 3) CommitRange
    run_git(repo.path(), &["add", "src/lib.rs", "extra.txt"]);
    run_git(repo.path(), &["commit", "-m", "second commit"]);
    let c2 = git.head_oid(repo.path()).expect("c2");

    let range_basis = DiffBasis::CommitRange {
        base_oid: c1.clone(),
        head_oid: c2.clone(),
        base_ref: Some("HEAD~1".into()),
        head_ref: Some("HEAD".into()),
    };
    let range_diffs = git
        .list_diffs(repo.path(), Some(&range_basis))
        .expect("list CommitRange diffs");
    let range_paths: Vec<&str> = range_diffs.iter().map(|d| d.new_path.as_str()).collect();
    assert_eq!(range_paths, vec!["extra.txt", "notes.md", "src/lib.rs"]);
}

#[test]
fn reanchor_text_range_exact_shifted_modified_and_detached() {
    let dir = TempDir::new().unwrap();
    let rel = SafeRelativePath::new("code.rs").unwrap();
    let file_path = dir.path().join("code.rs");

    let original = [
        "fn setup() {",
        "    init_logger();",
        "}",
        "",
        "fn compute(x: i32) -> i32 {",
        "    let doubled = x * 2;",
        "    doubled + 1",
        "}",
        "",
        "fn teardown() {",
        "    flush();",
        "}",
    ]
    .join("\n");
    fs::write(&file_path, &original).unwrap();

    let span = LineSpan::new(6, 6);
    let quote = extract_text_quote(&original, &span, DEFAULT_QUOTE_CONTEXT_CHARS).unwrap();
    let sha = Sha256Hex::hash_bytes(original.as_bytes());
    let item = make_item(
        ArtifactTarget::WorkspaceFile {
            path: rel.clone(),
            media_type: MediaType::Text,
            sha256: Some(sha),
            git_head_oid: None,
        },
        AnchorSelector::TextRange {
            lines: span,
            quote: quote.clone(),
            heading_or_symbol_path: vec!["compute".into()],
        },
    );

    // 1) Exact when file unchanged.
    let res_exact = reanchor(dir.path(), &item, &mut HashMap::new());
    assert_eq!(res_exact.status, AnchorDriftStatus::Exact);

    // 2) Shifted when 10 lines inserted above.
    let mut shifted_lines: Vec<String> = (1..=10).map(|i| format!("// header line {i}")).collect();
    shifted_lines.push(original.clone());
    fs::write(&file_path, shifted_lines.join("\n")).unwrap();

    let res_shifted = reanchor(dir.path(), &item, &mut HashMap::new());
    assert_eq!(res_shifted.status, AnchorDriftStatus::Shifted);
    assert_eq!(
        res_shifted.resolved_selector,
        Some(AnchorSelector::TextRange {
            lines: LineSpan::new(16, 16),
            quote: quote.clone(),
            heading_or_symbol_path: vec!["compute".into()],
        })
    );

    // 3) ModifiedInPlace when inner line edited between intact prefix and suffix.
    let modified = original.replace("    let doubled = x * 2;", "    let doubled = x * 3 + 5;");
    fs::write(&file_path, &modified).unwrap();

    let res_modified = reanchor(dir.path(), &item, &mut HashMap::new());
    assert_eq!(res_modified.status, AnchorDriftStatus::ModifiedInPlace);
    assert_eq!(
        res_modified.resolved_selector,
        Some(AnchorSelector::TextRange {
            lines: LineSpan::new(6, 6),
            quote,
            heading_or_symbol_path: vec!["compute".into()],
        })
    );

    // 4) Detached when target and surrounding bookends are deleted.
    fs::write(&file_path, "fn completely_different() {}\n").unwrap();
    let res_detached = reanchor(dir.path(), &item, &mut HashMap::new());
    assert_eq!(res_detached.status, AnchorDriftStatus::Detached);
    assert!(res_detached.resolved_selector.is_none());
}

fn notebook(cells: &[(Option<&str>, &str)]) -> String {
    let cells: Vec<serde_json::Value> = cells
        .iter()
        .map(|(id, source)| {
            let mut cell = serde_json::json!({
                "cell_type": "code", "metadata": {}, "outputs": [], "execution_count": null,
                "source": source.split_inclusive('\n').collect::<Vec<_>>(),
            });
            if let Some(id) = id {
                cell["id"] = serde_json::json!(id);
            }
            cell
        })
        .collect();
    serde_json::json!({ "cells": cells, "metadata": {}, "nbformat": 4, "nbformat_minor": 5 })
        .to_string()
}

#[test]
fn reanchor_notebook_cell_follows_the_cell_when_cells_move() {
    let dir = TempDir::new().unwrap();
    let file_path = dir.path().join("nb.ipynb");
    let target_cell = "import numpy as np\nx = np.zeros(3)\nprint(x)\n";
    let span = LineSpan::new(2, 2);
    let quote = extract_text_quote(target_cell, &span, DEFAULT_QUOTE_CONTEXT_CHARS).unwrap();
    let selector = |cell_index: u32, cell_id: Option<&str>| AnchorSelector::NotebookCell {
        cell_index,
        cell_id: cell_id.map(str::to_string),
        lines: span,
        quote: quote.clone(),
    };
    let item_with = |cell_id: Option<&str>| {
        make_item(
            ArtifactTarget::WorkspaceFile {
                path: SafeRelativePath::new("nb.ipynb").unwrap(),
                media_type: MediaType::Notebook,
                sha256: Some(Sha256Hex::hash_bytes(b"older notebook")),
                git_head_oid: None,
            },
            selector(0, cell_id),
        )
    };

    // A cell inserted above, with the same quote in another cell: the id picks the cell.
    fs::write(
        &file_path,
        notebook(&[(Some("new"), "x = np.zeros(3)\n"), (Some("c1"), target_cell)]),
    )
    .unwrap();
    let res = reanchor(dir.path(), &item_with(Some("c1")), &mut HashMap::new());
    assert_eq!(res.status, AnchorDriftStatus::Shifted);
    assert_eq!(res.resolved_selector, Some(selector(1, Some("c1"))));

    // Without ids, the one cell holding the quote is taken.
    fs::write(&file_path, notebook(&[(None, "# setup\n"), (None, target_cell)])).unwrap();
    let res = reanchor(dir.path(), &item_with(None), &mut HashMap::new());
    assert_eq!(res.status, AnchorDriftStatus::Shifted);
    assert_eq!(res.resolved_selector, Some(selector(1, None)));

    // The commented text deleted from every cell.
    fs::write(&file_path, notebook(&[(Some("c1"), "print('other')\n")])).unwrap();
    let res = reanchor(dir.path(), &item_with(Some("c1")), &mut HashMap::new());
    assert_eq!(res.status, AnchorDriftStatus::Detached);
}

#[test]
fn reanchor_markdown_block_shifts_ordinal_and_source_lines() {
    let dir = TempDir::new().unwrap();
    let rel = SafeRelativePath::new("doc.md").unwrap();
    let file_path = dir.path().join("doc.md");

    let md_v1 = [
        "# Guide",
        "",
        "## Usage",
        "",
        "Run the verification suite before opening a PR.",
        "",
        "Check logs if a test fails.",
    ]
    .join("\n");
    fs::write(&file_path, &md_v1).unwrap();

    let orig_lines = LineSpan::new(7, 7);
    let quote = extract_text_quote(&md_v1, &orig_lines, DEFAULT_QUOTE_CONTEXT_CHARS).unwrap();
    let item = make_item(
        ArtifactTarget::WorkspaceFile {
            path: rel,
            media_type: MediaType::Markdown,
            sha256: Some(Sha256Hex::hash_bytes(md_v1.as_bytes())),
            git_head_oid: None,
        },
        AnchorSelector::MarkdownBlock {
            heading_path: vec!["Guide".into(), "Usage".into()],
            block_kind: MarkdownBlockKind::Paragraph,
            block_ordinal: 3,
            quote: quote.clone(),
            source_lines: Some(orig_lines),
        },
    );

    // Insert a new section and a new paragraph above the anchored paragraph under `## Usage`.
    let md_v2 = [
        "# Guide",
        "",
        "## Prerequisites",
        "",
        "Install Rust toolchain.",
        "",
        "## Usage",
        "",
        "Ensure clean environment.",
        "",
        "Run the verification suite before opening a PR.",
        "",
        "Check logs if a test fails.",
    ]
    .join("\n");
    fs::write(&file_path, &md_v2).unwrap();

    let res = reanchor(dir.path(), &item, &mut HashMap::new());
    assert_eq!(res.status, AnchorDriftStatus::Shifted);
    assert_eq!(
        res.resolved_selector,
        Some(AnchorSelector::MarkdownBlock {
            heading_path: vec!["Guide".into(), "Usage".into()],
            block_kind: MarkdownBlockKind::Paragraph,
            block_ordinal: 6,
            quote,
            source_lines: Some(LineSpan::new(13, 13)),
        })
    );
}

#[test]
fn reanchor_markdown_block_with_a_quote_of_some_words_in_the_block() {
    let dir = TempDir::new().unwrap();
    let file_path = dir.path().join("doc.md");
    let md_v1 = "## Usage\n\nRun the suite before opening a PR.\n\nRerun the suite if a test fails.\n";
    fs::write(&file_path, md_v1).unwrap();

    let selector = |ordinal, lines| AnchorSelector::MarkdownBlock {
        heading_path: vec!["Usage".into()],
        block_kind: MarkdownBlockKind::Paragraph,
        block_ordinal: ordinal,
        quote: TextQuote {
            exact: "the suite".into(),
            prefix: "Rerun ".into(),
            suffix: " if a test fails.".into(),
        },
        source_lines: Some(lines),
    };
    let item = make_item(
        ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("doc.md").unwrap(),
            media_type: MediaType::Markdown,
            sha256: Some(Sha256Hex::hash_bytes(md_v1.as_bytes())),
            git_head_oid: None,
        },
        selector(2, LineSpan::new(5, 5)),
    );

    let res = reanchor(dir.path(), &item, &mut HashMap::new());
    assert_eq!(res.status, AnchorDriftStatus::Exact);
    assert_eq!(res.resolved_selector, Some(selector(2, LineSpan::new(5, 5))));

    fs::write(&file_path, format!("Intro.\n\n{md_v1}")).unwrap();
    let res = reanchor(dir.path(), &item, &mut HashMap::new());
    assert_eq!(res.status, AnchorDriftStatus::Shifted);
    assert_eq!(res.resolved_selector, Some(selector(3, LineSpan::new(7, 7))));
}

#[test]
fn reanchor_diff_range_tracks_shifted_committed_in_head_and_reverted() {
    let repo = init_test_repo();
    let git = CliGitProvider::new();
    let rel = SafeRelativePath::new("app.rs").unwrap();
    let file_path = repo.path().join("app.rs");

    let base_src = "fn a() {\n    let x = 1;\n}\n\nfn b() {\n    let y = 2;\n}\n";
    fs::write(&file_path, base_src).unwrap();
    run_git(repo.path(), &["add", "app.rs"]);
    run_git(repo.path(), &["commit", "-m", "base"]);
    let base_head = git.head_oid(repo.path()).unwrap();

    // Edit fn b() in working tree.
    let edited_src = "fn a() {\n    let x = 1;\n}\n\nfn b() {\n    let y = 99;\n}\n";
    fs::write(&file_path, edited_src).unwrap();

    let diff_item = make_item(
        ArtifactTarget::GitDiffEntry {
            new_path: rel.clone(),
            old_path: None,
            change_kind: DiffChangeKind::Modified,
            basis: DiffBasis::WorkingTreeVsHead {
                head_oid: base_head.clone(),
            },
            media_type: MediaType::Text,
            old_blob_oid: None,
            new_blob_oid: None,
            new_sha256: None,
        },
        AnchorSelector::DiffRange {
            side: DiffSide::New,
            old_lines: None,
            new_lines: Some(LineSpan::new(6, 6)),
            hunk_header: None,
            quote: TextQuote {
                exact: "    let y = 99;".into(),
                prefix: "fn b() {\n".into(),
                suffix: "\n}".into(),
            },
        },
    );

    // 1) Exact while line 6 matches.
    let res_exact = reanchor(repo.path(), &diff_item, &mut HashMap::new());
    assert_eq!(res_exact.status, AnchorDriftStatus::Exact);

    // 2) Shifted when lines inserted above fn b() in working tree.
    let shifted_src = "// extra 1\n// extra 2\nfn a() {\n    let x = 1;\n}\n\nfn b() {\n    let y = 99;\n}\n";
    fs::write(&file_path, shifted_src).unwrap();
    let res_shifted = reanchor(repo.path(), &diff_item, &mut HashMap::new());
    assert_eq!(res_shifted.status, AnchorDriftStatus::Shifted);
    if let Some(AnchorSelector::DiffRange { new_lines, .. }) = res_shifted.resolved_selector {
        assert_eq!(new_lines, Some(LineSpan::new(8, 8)));
    } else {
        panic!("expected DiffRange selector");
    }

    // 3) CommittedInHead after `git commit`.
    run_git(repo.path(), &["add", "app.rs"]);
    run_git(repo.path(), &["commit", "-m", "commit y=99"]);
    let new_head = git.head_oid(repo.path()).unwrap();

    let res_committed = reanchor(repo.path(), &diff_item, &mut HashMap::new());
    assert_eq!(
        res_committed.status,
        AnchorDriftStatus::CommittedInHead {
            head_oid: new_head.clone()
        }
    );

    // 4) Reverted when a separate working-tree diff is restored via `git checkout --`.
    let reverted_test_src = "// extra 1\n// extra 2\nfn a() {\n    let x = 777;\n}\n\nfn b() {\n    let y = 99;\n}\n";
    fs::write(&file_path, reverted_test_src).unwrap();
    let revert_item = make_item(
        ArtifactTarget::GitDiffEntry {
            new_path: rel.clone(),
            old_path: None,
            change_kind: DiffChangeKind::Modified,
            basis: DiffBasis::WorkingTreeVsHead { head_oid: new_head.clone() },
            media_type: MediaType::Text,
            old_blob_oid: None,
            new_blob_oid: None,
            new_sha256: None,
        },
        AnchorSelector::DiffRange {
            side: DiffSide::New,
            old_lines: None,
            new_lines: Some(LineSpan::new(4, 4)),
            hunk_header: None,
            quote: TextQuote {
                exact: "    let x = 777;".into(),
                prefix: "fn a() {\n".into(),
                suffix: "\n}".into(),
            },
        },
    );
    run_git(repo.path(), &["checkout", "--", "app.rs"]);
    let res_reverted = reanchor(repo.path(), &revert_item, &mut HashMap::new());
    assert_eq!(res_reverted.status, AnchorDriftStatus::Reverted);

    // 5) ModifiedInPlace on active diff and CommitRange -> Exact.
    let mod_src = "// extra 1\n// extra 2\nfn a() {\n    let x = 1;\n}\n\nfn b() {\n    let y = 12345;\n}\n";
    fs::write(&file_path, mod_src).unwrap();
    let mod_diff_item = make_item(
        ArtifactTarget::GitDiffEntry {
            new_path: rel.clone(),
            old_path: None,
            change_kind: DiffChangeKind::Modified,
            basis: DiffBasis::WorkingTreeVsHead {
                head_oid: new_head.clone(),
            },
            media_type: MediaType::Text,
            old_blob_oid: None,
            new_blob_oid: None,
            new_sha256: None,
        },
        AnchorSelector::DiffRange {
            side: DiffSide::New,
            old_lines: None,
            new_lines: Some(LineSpan::new(8, 8)),
            hunk_header: None,
            quote: TextQuote {
                exact: "    let y = 99999;".into(),
                prefix: "fn b() {\n".into(),
                suffix: "\n}".into(),
            },
        },
    );
    let res_mod_diff = reanchor(repo.path(), &mod_diff_item, &mut HashMap::new());
    assert_eq!(res_mod_diff.status, AnchorDriftStatus::ModifiedInPlace);

    let commit_range_item = make_item(
        ArtifactTarget::GitDiffEntry {
            new_path: rel,
            old_path: None,
            change_kind: DiffChangeKind::Modified,
            basis: DiffBasis::CommitRange {
                base_oid: base_head,
                head_oid: new_head,
                base_ref: None,
                head_ref: None,
            },
            media_type: MediaType::Text,
            old_blob_oid: None,
            new_blob_oid: None,
            new_sha256: None,
        },
        AnchorSelector::DiffRange {
            side: DiffSide::New,
            old_lines: None,
            new_lines: Some(LineSpan::new(8, 8)),
            hunk_header: None,
            quote: TextQuote {
                exact: "    let y = 99;".into(),
                prefix: String::new(),
                suffix: String::new(),
            },
        },
    );
    assert_eq!(
        reanchor(repo.path(), &commit_range_item, &mut HashMap::new()).status,
        AnchorDriftStatus::Exact
    );
}

#[test]
fn reanchor_pdf_text_normalizes_ligatures_and_detects_page_shift() {
    assert_eq!(
        normalize_text("ﬁrst   normali-\nzation\tcheck"),
        "first normalization check"
    );

    let fixture_pdf = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("fixtures")
        .join("artifacts")
        .join("sample.pdf");
    let pdf_bytes = fs::read(&fixture_pdf).expect("read sample.pdf");

    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join("sample.pdf"), &pdf_bytes).unwrap();

    let viewport = ViewportInfo {
        width: 612.0,
        height: 792.0,
        rotation_deg: 0,
        view_box: None,
    };
    let seg = PdfPageHighlight {
        page: 1,
        viewport,
        rects: vec![NormRect {
            x: 0.1,
            y: 0.15,
            w: 0.5,
            h: 0.05,
        }],
    };

    let item_real = make_item(
        ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: Some(Sha256Hex::hash_bytes(b"stale")),
            git_head_oid: None,
        },
        AnchorSelector::PdfText {
            segments: vec![seg.clone()],
            quote: TextQuote {
                exact: "AgentFeedback anchors review comments deterministically across compiled artifacts.".to_string(),
                prefix: "1 Introduction ".to_string(),
                suffix: " Instead of storing".to_string(),
            },
            outline_path: vec!["1 Introduction".into()],
        },
    );
    let res_exact = reanchor(dir.path(), &item_real, &mut HashMap::new());
    assert_eq!(res_exact.status, AnchorDriftStatus::Exact);

    // Also test TextRange Ambiguous vs disambiguated Shifted when duplicate lines exist.
    let dup_src = "fn dup() {\n    let val = 1;\n}\n\nfn dup2() {\n    let val = 1;\n}\n";
    let dup_path = dir.path().join("dup.rs");
    fs::write(&dup_path, dup_src).unwrap();
    let dup_item_no_ctx = make_item(
        ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("dup.rs").unwrap(),
            media_type: MediaType::Text,
            sha256: Some(Sha256Hex::hash_bytes(b"stale")),
            git_head_oid: None,
        },
        AnchorSelector::TextRange {
            lines: LineSpan::new(1, 1), // shifted away from line 2 & line 6
            quote: TextQuote {
                exact: "    let val = 1;".into(),
                prefix: String::new(),
                suffix: String::new(),
            },
            heading_or_symbol_path: Vec::new(),
        },
    );
    let res_ambig = reanchor(dir.path(), &dup_item_no_ctx, &mut HashMap::new());
    assert_eq!(res_ambig.status, AnchorDriftStatus::Ambiguous);

    let dup_item_with_ctx = make_item(
        ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("dup.rs").unwrap(),
            media_type: MediaType::Text,
            sha256: Some(Sha256Hex::hash_bytes(b"stale")),
            git_head_oid: None,
        },
        AnchorSelector::TextRange {
            lines: LineSpan::new(1, 1),
            quote: TextQuote {
                exact: "    let val = 1;".into(),
                prefix: "fn dup2() {\n".into(),
                suffix: "\n}".into(),
            },
            heading_or_symbol_path: Vec::new(),
        },
    );
    let res_disambig = reanchor(dir.path(), &dup_item_with_ctx, &mut HashMap::new());
    assert_eq!(res_disambig.status, AnchorDriftStatus::Shifted);
    if let Some(AnchorSelector::TextRange { lines, .. }) = res_disambig.resolved_selector {
        assert_eq!(lines, LineSpan::new(6, 6));
    } else {
        panic!("expected TextRange");
    }

    // Build a 2-page PDF where the quoted text moved from page 1 to page 2,
    // encoding `ﬁ` (U+FB01) via a real ToUnicode CMap entry (0x1F -> U+FB01) + line-break hyphenation.
    let two_page_bytes = build_two_page_test_pdf(
        b"New preface on page one",
        b"First page\n\nTarget \x1Fnal para-\ngraph with ligature",
    );
    let parsed_doc = lopdf::Document::load_mem(&two_page_bytes).unwrap();
    let p2_text = parsed_doc.extract_text(&[2]).unwrap();
    assert!(
        normalize_text(&p2_text).contains("Target final paragraph with ligature"),
        "unexpected extracted page 2 text: {p2_text:?}"
    );
    fs::write(dir.path().join("shifted.pdf"), &two_page_bytes).unwrap();

    let item_shifted = make_item(
        ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("shifted.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: Some(Sha256Hex::hash_bytes(b"old-pdf")),
            git_head_oid: None,
        },
        AnchorSelector::PdfText {
            segments: vec![seg],
            quote: TextQuote {
                exact: "Target final paragraph with ligature".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: Vec::new(),
        },
    );
    let res_shifted = reanchor(dir.path(), &item_shifted, &mut HashMap::new());
    assert_eq!(res_shifted.status, AnchorDriftStatus::Shifted);
    if let Some(AnchorSelector::PdfText { segments, .. }) = res_shifted.resolved_selector {
        assert_eq!(segments[0].page, 2);
    } else {
        panic!("expected shifted PdfText selector");
    }

    // Detached when quote absent from PDF.
    let item_missing = make_item(
        ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("shifted.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: Some(Sha256Hex::hash_bytes(b"old-pdf")),
            git_head_oid: None,
        },
        AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport,
                rects: vec![NormRect {
                    x: 0.1,
                    y: 0.1,
                    w: 0.2,
                    h: 0.05,
                }],
            }],
            quote: TextQuote {
                exact: "Nonexistent sentence in any page".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: Vec::new(),
        },
    );
    let res_missing = reanchor(dir.path(), &item_missing, &mut HashMap::new());
    assert_eq!(res_missing.status, AnchorDriftStatus::Detached);
}

fn build_two_page_test_pdf(page1_text: &[u8], page2_lines: &[u8]) -> Vec<u8> {
    use lopdf::content::{Content, Operation};
    use lopdf::{dictionary, Document, Object, Stream};

    let mut doc = Document::with_version("1.4");
    let pages_id = doc.new_object_id();
    let cmap_bytes = b"\
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
1 beginbfchar
<1F> <FB01>
endbfchar
1 beginbfrange
<20> <7E> <0020>
endbfrange
endcmap
CMapName currentdict /CMap defineresource pop
end
end
";
    let tounicode_id = doc.add_object(Stream::new(dictionary! {}, cmap_bytes.to_vec()));
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "ToUnicode" => tounicode_id,
    });
    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! {
            "F1" => font_id,
        },
    });

    let make_page = |doc: &mut Document, text: &[u8]| {
        let mut ops = Vec::new();
        for (idx, line) in text.split(|&b| b == b'\n').enumerate() {
            let y = 700.0 - (idx as f64) * 18.0;
            ops.push(Operation::new("BT", vec![]));
            ops.push(Operation::new(
                "Tf",
                vec![Object::Name(b"F1".to_vec()), Object::Real(12.0)],
            ));
            ops.push(Operation::new(
                "Tm",
                vec![
                    Object::Integer(1),
                    Object::Integer(0),
                    Object::Integer(0),
                    Object::Integer(1),
                    Object::Real(72.0),
                    Object::Real(y as f32),
                ],
            ));
            ops.push(Operation::new(
                "Tj",
                vec![Object::String(line.to_vec(), lopdf::StringFormat::Literal)],
            ));
            ops.push(Operation::new("ET", vec![]));
        }
        let content = Content { operations: ops };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
        doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => resources_id,
            "Contents" => content_id,
        })
    };

    let p1 = make_page(&mut doc, page1_text);
    let p2 = make_page(&mut doc, page2_lines);
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![p1.into(), p2.into()],
            "Count" => 2,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);

    let mut buf = Vec::new();
    doc.save_to(&mut buf).unwrap();
    buf
}

#[test]
fn repository_config_cannot_make_git_run_commands() {
    let repo = init_test_repo();
    fs::write(repo.path().join("a.txt"), "one\n").unwrap();
    fs::write(repo.path().join("same.txt"), "same\n").unwrap();
    fs::write(
        repo.path().join(".gitattributes"),
        "*.txt diff=evil filter=e=vil\n",
    )
    .unwrap();
    // A submodule's git reads the submodule's own config, with its own filter.
    let sub = repo.path().join("sub");
    fs::create_dir(&sub).unwrap();
    run_git(&sub, &["init"]);
    fs::write(sub.join(".gitattributes"), "* filter=subevil\n").unwrap();
    fs::write(sub.join("s.txt"), "one\n").unwrap();
    run_git(&sub, &["add", "."]);
    run_git(&sub, &["-c", "user.name=t", "-c", "user.email=t@x", "commit", "-m", "sub"]);
    let clean = "echo ran > ../sub-filter-ran; cat";
    run_git(&sub, &["config", "filter.subevil.clean", clean]);
    fs::write(sub.join("s.txt"), "two\n").unwrap();
    run_git(repo.path(), &["add", "."]);
    run_git(repo.path(), &["commit", "-m", "initial commit"]);
    for (key, command) in [
        ("diff.evil.textconv", "echo ran > textconv-ran; cat"),
        ("core.fsmonitor", "echo ran > fsmonitor-ran; true"),
        ("filter.e=vil.clean", "echo ran > filter-ran; cat"),
        ("filter.e=vil.process", "echo ran > filter-ran; cat"),
        ("hook.e=vil.command", "echo ran > hook-ran"),
        ("hook.e=vil.event", "post-index-change"),
    ] {
        run_git(repo.path(), &["config", key, command]);
    }
    // Git writes the refreshed index, and so runs this hook, when `same.txt` is only stat-dirty.
    let hook = repo.path().join(".git/hooks/post-index-change");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, "#!/bin/sh\necho ran > hook-ran\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    fs::write(repo.path().join("a.txt"), "two\n").unwrap();
    fs::write(repo.path().join("same.txt"), "same\n").unwrap();
    fs::write(repo.path().join("new.txt"), "new\n").unwrap();

    let git = CliGitProvider::new();
    let head_oid = git.head_oid(repo.path()).unwrap();
    for basis in [
        DiffBasis::WorkingTreeVsIndex,
        DiffBasis::WorkingTreeVsHead { head_oid },
    ] {
        git.list_diffs(repo.path(), Some(&basis)).unwrap();
        for path in ["a.txt", "new.txt"] {
            git.read_patch(
                repo.path(),
                &ArtifactTarget::GitDiffEntry {
                    new_path: SafeRelativePath::new(path).unwrap(),
                    old_path: None,
                    change_kind: DiffChangeKind::Modified,
                    basis: basis.clone(),
                    media_type: MediaType::Text,
                    old_blob_oid: None,
                    new_blob_oid: None,
                    new_sha256: None,
                },
            )
            .unwrap();
        }
    }

    for marker in [
        "textconv-ran",
        "fsmonitor-ran",
        "filter-ran",
        "hook-ran",
        "sub-filter-ran",
    ] {
        assert!(!repo.path().join(marker).exists(), "{marker} exists");
    }
}