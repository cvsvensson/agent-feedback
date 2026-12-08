use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use feedback_app::{
    AppError, FeedbackService, GitProvider, ServiceConfig, SourceHintProvider,
};
use feedback_domain::{
    AnchorDriftStatus, AnchorSelector, ArtifactAnchor, ArtifactContent, ArtifactTarget, AuthorKind,
    CreateFeedbackRequest, DeleteFeedbackRequest, DiffBasis, DiffChangeKind, FeedbackItem,
    FeedbackStatus, GitDiffFileSummary, HostEvent, LineSpan, ListFeedbackQuery, MarkdownBlockKind,
    MediaType, ReopenFeedbackRequest, ReplyFeedbackRequest, ResolveFeedbackRequest,
    SafeRelativePath, SourceConfidence, SourceHint, TextQuote,
};
use feedback_domain::{
    IncomingDecisionRequest, ListFeedbackResponse, ThreadId, ThreadOrigin, ThreadRef,
};
use feedback_store::{DiskFeedbackStore, FeedbackStore, StoreLayout};
use pretty_assertions::assert_eq;
use tempfile::TempDir;

fn with_incoming() -> ListFeedbackQuery {
    ListFeedbackQuery {
        include_incoming: true,
        ..ListFeedbackQuery::default()
    }
}

/// Uses every listed Incoming thread, as the user would from the Incoming group.
fn adopt_all(svc: &FeedbackService, listed: &ListFeedbackResponse) {
    let threads = listed
        .items
        .iter()
        .filter(|t| t.incoming)
        .map(|t| ThreadRef {
            id: t.id.to_string(),
            expected_etag: Some(t.etag.clone()),
        })
        .collect();
    svc.adopt_feedback(&IncomingDecisionRequest { threads })
        .unwrap();
}

/// Keeps stores out of the real per-user data directory.
fn test_data_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("agent-feedback-test-data")
}

fn test_config(ws: &std::path::Path) -> ServiceConfig {
    ServiceConfig::new(ws).with_data_dir(test_data_dir())
}

fn store_dir(ws: &Path) -> std::path::PathBuf {
    let root = fs::canonicalize(ws).unwrap();
    StoreLayout::for_workspace(&test_data_dir(), &root)
        .root()
        .to_path_buf()
}

/// Every file and directory under `dir`, relative to it.
fn tree(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = ignore::WalkBuilder::new(dir)
        .standard_filters(false)
        .build()
        .filter_map(Result::ok)
        .filter_map(|e| {
            let rel = e.path().strip_prefix(dir).ok()?.to_string_lossy().into_owned();
            (!rel.is_empty()).then_some(rel)
        })
        .collect();
    out.sort();
    out
}
fn create_escaping_dir_link(link_path: &Path, outside_target: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside_target, link_path).is_ok()
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(outside_target, link_path).is_ok() {
            return true;
        }
        std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_path.to_string_lossy(),
                &outside_target.to_string_lossy(),
            ])
            .output()
            .is_ok_and(|out| out.status.success())
    }
}

#[test]
fn path_jailing_rejects_traversal_and_symlink_escapes() {
    let outside = TempDir::new().unwrap();
    fs::write(outside.path().join("secret.txt"), "top secret").unwrap();

    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("inside.txt"), "safe").unwrap();

    let svc = FeedbackService::open(test_config(ws.path())).unwrap();

    for bad in [
        "../secret.txt",
        "sub/../../secret.txt",
        "/etc/passwd",
        r"C:\Windows\win.ini",
        r"\\server\share\secret.txt",
    ] {
        let err = svc.resolve_untrusted_path(bad).unwrap_err();
        assert!(
            matches!(err, AppError::PathEscape { .. }),
            "expected PathEscape for `{bad}`, got {err:?}"
        );
        assert_eq!(err.exit_code(), 2);
    }

    let link_path = ws.path().join("escape_dir");
    if create_escaping_dir_link(&link_path, outside.path()) {
        let rel = SafeRelativePath::new("escape_dir/secret.txt").unwrap();
        let err = svc.resolve_jailed_path(&rel).unwrap_err();
        assert!(matches!(err, AppError::PathEscape { .. }));

        let missing_rel = SafeRelativePath::new("escape_dir/new_file.txt").unwrap();
        let err2 = svc.resolve_jailed_path(&missing_rel).unwrap_err();
        assert!(matches!(err2, AppError::PathEscape { .. }));
    }
}

#[test]
fn raw_read_refuses_oversized_files() {
    let ws = TempDir::new().unwrap();
    let big = fs::File::create(ws.path().join("big.bin")).unwrap();
    big.set_len(feedback_resolvers::util::MAX_RESOLVER_FILE_BYTES + 1)
        .unwrap();
    drop(big);
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    assert!(svc.read_raw_workspace_file_untrusted("big.bin").is_err());
}

#[test]
fn workspace_discovery_respects_gitignore_classifies_media_and_counts_threads() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join(".gitignore"), "ignored.rs\nignored_dir/\n").unwrap();
    fs::create_dir_all(ws.path().join("src")).unwrap();
    fs::create_dir_all(ws.path().join("docs")).unwrap();
    fs::create_dir_all(ws.path().join("ignored_dir")).unwrap();
    fs::create_dir_all(ws.path().join("node_modules/pkg")).unwrap();
    fs::create_dir_all(ws.path().join("target/debug")).unwrap();
    fs::create_dir_all(ws.path().join(".git/objects")).unwrap();

    fs::write(ws.path().join("src/main.rs"), "fn main() {}\n").unwrap();
    fs::write(ws.path().join("docs/spec.md"), "# Spec\n\nHello\n").unwrap();
    fs::write(ws.path().join("docs/paper.qmd"), "# Paper\n").unwrap();
    fs::write(ws.path().join("docs/diagram.svg"), "<svg></svg>").unwrap();
    fs::write(ws.path().join("docs/plot.png"), [0x89, b'P', b'N', b'G']).unwrap();
    fs::write(ws.path().join("docs/report.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(ws.path().join("docs/raw.dat"), [0u8, 1, 2, 3, 255]).unwrap();
    fs::write(ws.path().join("ignored.rs"), "// ignored").unwrap();
    fs::write(ws.path().join("ignored_dir/skip.rs"), "// ignored").unwrap();
    fs::write(ws.path().join("node_modules/pkg/index.js"), "// skip").unwrap();
    fs::write(ws.path().join("target/debug/out.rs"), "// skip").unwrap();
    fs::write(ws.path().join(".git/objects/x.txt"), "// skip").unwrap();

    let svc = FeedbackService::open(test_config(ws.path())).unwrap();

    // Create 1 Open and 1 Resolved comment on src/main.rs
    svc.create_feedback(CreateFeedbackRequest {
        anchor: ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: SafeRelativePath::new("src/main.rs").unwrap(),
                media_type: MediaType::Text,
                sha256: None,
                git_head_oid: None,
            },
            selector: AnchorSelector::WholeArtifact,
        },
        body: "Open item".to_string(),
        author: AuthorKind::User,
        source_hints: Vec::new(),
    })
    .unwrap();

    let to_resolve = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("src/main.rs").unwrap(),
                    media_type: MediaType::Text,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::WholeArtifact,
            },
            body: "Fix me".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap();
    svc.resolve_feedback(
        &to_resolve.item.id.to_string(),
        ResolveFeedbackRequest {
            reply: Some("Fixed".to_string()),
            author: AuthorKind::Agent,
            expected_etag: Some(to_resolve.etag),
        },
    )
    .unwrap();

    let files = svc.list_workspace_files(None).unwrap();
    let paths: Vec<_> = files.iter().map(|f| (f.path.as_str(), f.media_type)).collect();
    assert!(
        !paths.iter().any(|(p, _)| {
            *p == "ignored.rs"
                || *p == "docs/raw.dat"
                || p.split('/').any(|seg| {
                    matches!(
                        seg,
                        "ignored_dir" | "node_modules" | "target" | ".git"
                    )
                })
        }),
        "unexpected excluded paths in {paths:?}"
    );

    assert!(paths.contains(&("src/main.rs", MediaType::Text)));
    assert!(paths.contains(&("docs/spec.md", MediaType::Markdown)));
    assert!(paths.contains(&("docs/paper.qmd", MediaType::Markdown)));
    assert!(paths.contains(&("docs/diagram.svg", MediaType::Svg)));
    assert!(paths.contains(&("docs/plot.png", MediaType::RasterImage)));
    assert!(paths.contains(&("docs/report.pdf", MediaType::Pdf)));

    let main_entry = files.iter().find(|f| f.path.as_str() == "src/main.rs").unwrap();
    assert_eq!(main_entry.open_count, 1);
    assert_eq!(main_entry.resolved_count, 1);
    assert_eq!(main_entry.total_count, 2);

    let bin_artifact = svc
        .read_workspace_artifact_by_path("docs/diagram.svg")
        .unwrap();
    match bin_artifact {
        ArtifactContent::Binary {
            media_type,
            mime_type,
            ..
        } => {
            assert_eq!(media_type, MediaType::Svg);
            assert_eq!(mime_type, "image/svg+xml");
        }
        other => panic!("expected Binary for svg, got {other:?}"),
    }
}

#[test]
fn auto_quote_extraction_and_live_drift_detection() {
    let ws = TempDir::new().unwrap();
    let file_rel = SafeRelativePath::new("lib.rs").unwrap();
    let file_abs = ws.path().join("lib.rs");
    fs::write(
        &file_abs,
        "fn alpha() {}\nfn target_fn() {\n    let x = 42;\n}\nfn omega() {}\n",
    )
    .unwrap();

    let svc = FeedbackService::open(test_config(ws.path())).unwrap();

    let detail = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: file_rel,
                    media_type: MediaType::Text,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::TextRange {
                    lines: LineSpan::new(2, 3),
                    quote: TextQuote {
                        exact: String::new(),
                        prefix: String::new(),
                        suffix: String::new(),
                    },
                    heading_or_symbol_path: Vec::new(),
                },
            },
            body: "Check this block".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap();

    match &detail.item.anchor.selector {
        AnchorSelector::TextRange { quote, .. } => {
            assert_eq!(quote.exact, "fn target_fn() {\n    let x = 42;");
            assert_eq!(quote.prefix, "fn alpha() {}\n");
            assert!(quote.suffix.starts_with("\n}\nfn omega()"));
        }
        other => panic!("unexpected selector: {other:?}"),
    }
    assert_eq!(
        detail.resolution.as_ref().unwrap().status,
        AnchorDriftStatus::Exact
    );

    // Insert 3 lines above -> Shifted to 5..=6
    fs::write(
        &file_abs,
        "// header 1\n// header 2\n// header 3\nfn alpha() {}\nfn target_fn() {\n    let x = 42;\n}\nfn omega() {}\n",
    )
    .unwrap();
    let shifted = svc.get_feedback(&detail.item.id.to_string()).unwrap();
    let res = shifted.resolution.unwrap();
    assert_eq!(res.status, AnchorDriftStatus::Shifted);
    match res.resolved_selector.unwrap() {
        AnchorSelector::TextRange { lines, .. } => assert_eq!(lines, LineSpan::new(5, 6)),
        other => panic!("unexpected resolved selector: {other:?}"),
    }

    // Duplicate with identical context -> Ambiguous
    fs::write(
        &file_abs,
        "// header 1\n// header 2\n// header 3\nfn alpha() {}\nfn target_fn() {\n    let x = 42;\n}\nfn omega() {}\nfn alpha() {}\nfn target_fn() {\n    let x = 42;\n}\nfn omega() {}\n",
    )
    .unwrap();
    let ambiguous = svc.get_feedback(&detail.item.id.to_string()).unwrap();
    assert_eq!(
        ambiguous.resolution.unwrap().status,
        AnchorDriftStatus::Ambiguous
    );

    // Remove -> Detached
    fs::remove_file(&file_abs).unwrap();
    let detached = svc.get_feedback(&detail.item.id.to_string()).unwrap();
    assert_eq!(
        detached.resolution.unwrap().status,
        AnchorDriftStatus::Detached
    );
}

#[test]
fn list_path_filter_accepts_platform_separators_and_rejects_escapes() {
    let ws = TempDir::new().unwrap();
    fs::create_dir(ws.path().join("docs")).unwrap();
    fs::write(ws.path().join("docs/notes.md"), "# Notes
").unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    svc.create_feedback_on_file("docs/notes.md", None, "Fix".to_string(), AuthorKind::User)
        .unwrap();

    let query = |path: &str| ListFeedbackQuery {
        path: Some(path.to_string()),
        ..ListFeedbackQuery::default()
    };
    assert_eq!(svc.list_feedback(&query(r"docs\notes.md")).unwrap().items.len(), 1);
    let err = svc.list_feedback(&query("../notes.md")).unwrap_err();
    assert_eq!(err.error_code(), "validation_error");
}

#[test]
fn list_feedback_filters_two_state_transitions_and_physical_delete() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("paper.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(ws.path().join("paper.tex"), "\\section{Intro}\nHello world\n").unwrap();
    fs::write(ws.path().join("notes.md"), "# Notes\n\nParagraph one\n").unwrap();

    let svc = FeedbackService::open(test_config(ws.path())).unwrap();

    let t1 = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("paper.pdf").unwrap(),
                    media_type: MediaType::Pdf,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::WholeArtifact,
            },
            body: "Clarify abstract notation".to_string(),
            author: AuthorKind::User,
            source_hints: vec![SourceHint {
                path: SafeRelativePath::new("paper.tex").unwrap(),
                lines: LineSpan::new(2, 2),
                confidence: SourceConfidence::Deterministic,
                resolver: "synctex".to_string(),
                note: None,
            }],
        })
        .unwrap();

    let t2 = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("notes.md").unwrap(),
                    media_type: MediaType::Markdown,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::MarkdownBlock {
                    heading_path: vec!["Notes".to_string()],
                    block_kind: MarkdownBlockKind::Paragraph,
                    block_ordinal: 0,
                    quote: TextQuote {
                        exact: String::new(),
                        prefix: String::new(),
                        suffix: String::new(),
                    },
                    source_lines: Some(LineSpan::new(3, 3)),
                },
            },
            body: "Fix typo".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap();

    let t2_res = svc
        .resolve_feedback(
            &t2.item.id.to_string(),
            ResolveFeedbackRequest {
                reply: Some("Fixed wording".to_string()),
                author: AuthorKind::Agent,
                expected_etag: Some(t2.etag),
            },
        )
        .unwrap();
    assert_eq!(t2_res.item.status, FeedbackStatus::Resolved);
    assert_eq!(t2_res.item.comments.len(), 2);

    // User reply on resolved automatically reopens to Open!
    let t2_reopened = svc
        .reply_feedback(
            &t2.item.id.to_string(),
            ReplyFeedbackRequest {
                body: "Actually please rephrase".to_string(),
                author: AuthorKind::User,
                expected_etag: Some(t2_res.etag),
            },
        )
        .unwrap();
    assert_eq!(t2_reopened.item.status, FeedbackStatus::Open);

    // Explicit resolve -> reopen
    let t2_res2 = svc
        .resolve_feedback(
            &t2.item.id.to_string(),
            ResolveFeedbackRequest {
                reply: None,
                author: AuthorKind::User,
                expected_etag: Some(t2_reopened.etag),
            },
        )
        .unwrap();
    assert_eq!(t2_res2.item.status, FeedbackStatus::Resolved);

    // Filter by source_hint path ("paper.tex") and status=resolved -> counts still show open=1!
    let tex_list = svc
        .list_feedback(&ListFeedbackQuery {
            path: Some("paper.tex".to_string()),
            status: Some(vec![FeedbackStatus::Resolved]),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(tex_list.counts.open, 1);
    assert_eq!(tex_list.counts.resolved, 0);
    assert_eq!(tex_list.counts.total, 1);
    assert_eq!(tex_list.total_matched, 0);

    // Search filter case-insensitive
    let searched = svc
        .list_feedback(&ListFeedbackQuery {
            search: Some("ABSTRACT".to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(searched.total_matched, 1);
    assert_eq!(searched.items[0].id, t1.item.id);
    assert_eq!(searched.items[0].first_comment, "Clarify abstract notation");
    assert_eq!(searched.items[0].last_comment, None);

    // Explicit reopen
    let t2_reopen2 = svc
        .reopen_feedback(
            &t2.item.id.to_string(),
            ReopenFeedbackRequest {
                reply: Some("Reopened".to_string()),
                author: AuthorKind::User,
                expected_etag: Some(t2_res2.etag),
            },
        )
        .unwrap();
    assert_eq!(t2_reopen2.item.status, FeedbackStatus::Open);

    // Physical delete removes <uuid>.json
    let t1_path = svc.store().layout().thread_path(t1.item.id);
    assert!(t1_path.exists());
    svc.delete_feedback(
        &t1.item.id.to_string(),
        DeleteFeedbackRequest {
            expected_etag: Some(t1.etag),
        },
    )
    .unwrap();
    assert!(!t1_path.exists());
}

struct StubGitProvider;
impl GitProvider for StubGitProvider {
    fn head_oid(&self, _canonical_workspace_root: &Path) -> Option<String> {
        Some("cafebabe".to_string())
    }

    fn list_diffs(
        &self,
        _canonical_workspace_root: &Path,
        _basis: Option<&DiffBasis>,
    ) -> Result<Vec<GitDiffFileSummary>, AppError> {
        Ok(vec![GitDiffFileSummary {
            new_path: SafeRelativePath::new("lib.rs").unwrap(),
            old_path: Some(SafeRelativePath::new("lib.rs").unwrap()),
            change_kind: DiffChangeKind::Modified,
            media_type: MediaType::Text,
            basis: DiffBasis::WorkingTreeVsIndex,
            additions: 2,
            deletions: 1,
            is_binary: false,
            open_count: 0,
            resolved_count: 0,
            total_count: 0,
        }])
    }
}

struct StubSourceResolver;
impl SourceHintProvider for StubSourceResolver {
    fn resolve_hints(
        &self,
        _canonical_workspace_root: &Path,
        _anchor: &ArtifactAnchor,
    ) -> Vec<SourceHint> {
        vec![SourceHint {
            path: SafeRelativePath::new("lib.rs").unwrap(),
            lines: LineSpan::new(1, 1),
            confidence: SourceConfidence::Deterministic,
            resolver: "stub".to_string(),
            note: None,
        }]
    }
}

#[test]
fn pluggable_git_provider_and_source_resolver_hooks_wire_cleanly() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("lib.rs"), "fn main() {}\n").unwrap();

    let svc = FeedbackService::open(test_config(ws.path()))
        .unwrap()
        .with_git_provider(Arc::new(StubGitProvider))
        .with_hint_provider(Arc::new(StubSourceResolver));

    // Create comment on GitDiffEntry -> receives SourceHint from StubSourceResolver
    let diff_target = ArtifactTarget::GitDiffEntry {
        new_path: SafeRelativePath::new("lib.rs").unwrap(),
        old_path: Some(SafeRelativePath::new("lib.rs").unwrap()),
        change_kind: DiffChangeKind::Modified,
        basis: DiffBasis::WorkingTreeVsIndex,
        media_type: MediaType::Text,
        old_blob_oid: None,
        new_blob_oid: None,
        new_sha256: None,
    };
    let created = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: diff_target.clone(),
                selector: AnchorSelector::WholeArtifact,
            },
            body: "Diff note".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap();
    assert_eq!(created.item.source_hints.len(), 1);
    assert_eq!(created.item.source_hints[0].resolver, "stub");

    let diffs = svc.list_diffs(None).unwrap();
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0].open_count, 1);
    assert_eq!(diffs[0].total_count, 1);
}

#[test]
fn doctor_reports_an_empty_store() {
    let ws = TempDir::new().unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let report = svc.doctor().unwrap();
    assert_eq!(report.store_dir, store_dir(ws.path()));
    assert_eq!((report.active_threads, report.blob_count), (0, 0));
    assert!(report.warnings.is_empty());
}

#[tokio::test]
async fn watcher_broadcasts_external_store_writes_deletes_and_artifact_changes() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("hello.rs"), "fn hi() {}\n").unwrap();

    let svc = FeedbackService::open(ServiceConfig {
        watch_debounce: Duration::from_millis(50),
        ..test_config(ws.path())
    })
    .unwrap();
    let mut rx = svc.subscribe();
    let _watcher = svc.start_watcher().unwrap();

    tokio::time::sleep(Duration::from_millis(80)).await;

    // The store does not exist yet; the watcher picks it up once another process creates it.
    let external_store = DiskFeedbackStore::new(svc.store().layout().root());
    let ext_item = FeedbackItem::create(
        ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: SafeRelativePath::new("hello.rs").unwrap(),
                media_type: MediaType::Text,
                sha256: None,
                git_head_oid: None,
            },
            selector: AnchorSelector::WholeArtifact,
        },
        "External note".to_string(),
        AuthorKind::Agent,
        Vec::new(),
        Utc::now(),
    )
    .unwrap();
    let ext_id = ext_item.id;
    external_store.create(ext_item).unwrap();

    fs::write(ws.path().join("hello.rs"), "fn hi_v2() {}\n").unwrap();

    let mut saw_store = false;
    let mut saw_artifact = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline && (!saw_store || !saw_artifact) {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(400), rx.recv()).await {
            match ev {
                HostEvent::StoreUpdated { thread_id, .. }
                    if thread_id.is_none_or(|id| id == ext_id) =>
                {
                    saw_store = true;
                }
                HostEvent::ArtifactChanged { paths }
                    if paths.iter().any(|p| p.as_str() == "hello.rs") =>
                {
                    saw_artifact = true;
                }
                _ => {}
            }
        }
    }

    assert!(saw_store, "expected StoreUpdated from external store write");
    assert!(saw_artifact, "expected ArtifactChanged from file modification");

    // External physical delete must broadcast StoreUpdated { action: Some("deleted") }
    external_store.delete(ext_id, None).unwrap();
    let mut saw_delete = false;
    let delete_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < delete_deadline && !saw_delete {
        if let Ok(Ok(HostEvent::StoreUpdated {
            thread_id: Some(id),
            action: Some(act),
            ..
        })) = tokio::time::timeout(Duration::from_millis(400), rx.recv()).await
        {
            if id == ext_id && act == "deleted" {
                saw_delete = true;
            }
        }
    }
    assert!(saw_delete, "expected StoreUpdated deleted event from external delete");
}

#[tokio::test]
async fn watcher_suppresses_duplicate_self_echo_on_in_process_create_and_delete() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("echo.rs"), "fn a() {}\n").unwrap();

    let svc = FeedbackService::open(ServiceConfig {
        watch_debounce: Duration::from_millis(40),
        ..test_config(ws.path())
    })
    .unwrap();
    let mut rx = svc.subscribe();
    let _watcher = svc.start_watcher().unwrap();

    tokio::time::sleep(Duration::from_millis(80)).await;

    let created = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("echo.rs").unwrap(),
                    media_type: MediaType::Text,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::WholeArtifact,
            },
            body: "In-process write".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap();

    let mut create_events = 0usize;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(300);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(HostEvent::StoreUpdated {
            thread_id: Some(id),
            ..
        })) = tokio::time::timeout(Duration::from_millis(80), rx.recv()).await
        {
            if id == created.item.id {
                create_events += 1;
            }
        }
    }
    assert_eq!(create_events, 1, "self-echo from create must be suppressed");

    svc.delete_feedback(&created.item.id.to_string(), DeleteFeedbackRequest::default())
        .unwrap();

    let mut delete_events = 0usize;
    let deadline2 = tokio::time::Instant::now() + Duration::from_millis(300);
    while tokio::time::Instant::now() < deadline2 {
        if let Ok(Ok(HostEvent::StoreUpdated {
            thread_id: Some(id),
            ..
        })) = tokio::time::timeout(Duration::from_millis(80), rx.recv()).await
        {
            if id == created.item.id {
                delete_events += 1;
            }
        }
    }
    assert_eq!(delete_events, 1, "self-echo from delete must be suppressed");
}

#[test]
fn default_service_wires_git_reconciler_and_source_resolver_pipeline() {
    let fx = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/artifacts");
    let ws = TempDir::new().unwrap();

    fs::copy(fx.join("sample.tex"), ws.path().join("sample.tex")).unwrap();
    fs::copy(fx.join("sample.pdf"), ws.path().join("sample.pdf")).unwrap();
    fs::copy(fx.join("sample.synctex.gz"), ws.path().join("sample.synctex.gz")).unwrap();
    fs::copy(fx.join("sample.rs"), ws.path().join("sample.rs")).unwrap();

    // Initialize a real git repo and make an initial commit + working-tree modification.
    let run_git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(ws.path())
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("git executes");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&["init"]);
    run_git(&["config", "user.name", "App Tester"]);
    run_git(&["config", "user.email", "app@example.com"]);
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "init"]);

    let orig_rs = fs::read_to_string(ws.path().join("sample.rs")).unwrap();
    fs::write(
        ws.path().join("sample.rs"),
        format!("{orig_rs}\npub fn added_for_diff() -> usize {{ 42 }}\n"),
    )
    .unwrap();

    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let diffs = svc.list_diffs(None).unwrap();
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0].new_path.as_str(), "sample.rs");

    // Create PDF SpatialRegion comment -> auto-resolves Deterministic SyncTeX hint to sample.tex:24.
    let pdf_detail = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("sample.pdf").unwrap(),
                    media_type: MediaType::Pdf,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::SpatialRegion {
                    page: Some(1),
                    diff_side: None,
                    geometry: feedback_domain::Geometry2D::Rect {
                        x: 160.0 / 612.0,
                        y: 360.0 / 792.0,
                        w: 200.0 / 612.0,
                        h: 60.0 / 792.0,
                    },
                    viewport: feedback_domain::ViewportInfo {
                        width: 612.0,
                        height: 792.0,
                        rotation_deg: 0,
                        view_box: None,
                    },
                    snapshot: None,
                    context_snapshot: None,
                    nearby_text: Some("Throughput Bar Chart Placeholder".to_string()),
                    outline_path: vec!["1.1 Methodology".to_string()],
                },
            },
            body: "Check figure axes".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap();

    assert_eq!(pdf_detail.item.source_hints.len(), 1);
    assert_eq!(pdf_detail.item.source_hints[0].path.as_str(), "sample.tex");
    assert_eq!(pdf_detail.item.source_hints[0].lines, LineSpan::new(24, 24));
    assert_eq!(
        pdf_detail.item.source_hints[0].confidence,
        SourceConfidence::Deterministic
    );
    assert_eq!(pdf_detail.item.source_hints[0].resolver, "synctex");

    // Simulate stale source hint and verify refresh_feedback updates it from ResolverPipeline.
    let stale_id = pdf_detail.item.id;
    svc.store()
        .mutate_thread(stale_id, Some(&pdf_detail.etag), &mut |item| {
            item.source_hints = vec![SourceHint {
                path: SafeRelativePath::new("sample.tex").unwrap(),
                lines: LineSpan::new(1, 1),
                confidence: SourceConfidence::Heuristic,
                resolver: "heuristic".to_string(),
                note: None,
            }];
            Ok(())
        })
        .unwrap();

    svc.refresh_feedback(Some(&stale_id.to_string()), None)
        .unwrap();
    let refreshed = svc.get_feedback(&stale_id.to_string()).unwrap();
    assert_eq!(refreshed.item.source_hints.len(), 1);
    assert_eq!(
        refreshed.item.source_hints[0].confidence,
        SourceConfidence::Deterministic
    );
    assert_eq!(refreshed.item.source_hints[0].lines, LineSpan::new(24, 24));
}

fn build_annotated_sample_pdf(
    sample_pdf_bytes: &[u8],
    extra_sticky_notes: &[(&str, &str, [i64; 4])],
) -> Vec<u8> {
    use lopdf::{dictionary, encode_utf16_be, Document, Object, StringFormat};

    let mut doc = Document::load_mem(sample_pdf_bytes).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    let mut annots: Vec<Object> = Vec::new();

    // 1) Primary sticky note over figure chart box -> SyncTeX sample.tex:24.
    let sticky_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "Rect" => vec![160.into(), 372.into(), 184.into(), 396.into()],
        "Contents" => Object::string_literal("Figure bars need units"),
        "NM" => Object::string_literal("edge-note-1"),
    });
    annots.push(sticky_id.into());

    // 2) Highlight over "1 Introduction" with UTF-16BE BOM /Contents -> SyncTeX sample.tex:10.
    let mut utf16 = Vec::new();
    encode_utf16_be("Review §1 intro wording — café", &mut utf16);
    let hl_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Highlight",
        "Rect" => vec![72.into(), 676.into(), 212.into(), 696.into()],
        "QuadPoints" => vec![
            72.into(), 696.into(),
            212.into(), 696.into(),
            72.into(), 676.into(),
            212.into(), 676.into(),
        ],
        "Contents" => Object::String(utf16, StringFormat::Hexadecimal),
        "NM" => Object::string_literal("edge-hl-1"),
    });
    annots.push(hl_id.into());

    // 3) Decorative empty highlight + Popup mirror that must be skipped.
    let empty_hl = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Highlight",
        "Rect" => vec![72.into(), 530.into(), 250.into(), 550.into()],
        "Subj" => Object::string_literal("Highlight"),
    });
    let popup = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Popup",
        "Rect" => vec![200.into(), 372.into(), 320.into(), 450.into()],
        "Contents" => Object::string_literal("Popup mirror"),
        "Parent" => sticky_id,
    });
    annots.push(empty_hl.into());
    annots.push(popup.into());

    for (nm, body, rect) in extra_sticky_notes {
        let extra = doc.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Text",
            "Rect" => vec![rect[0].into(), rect[1].into(), rect[2].into(), rect[3].into()],
            "Contents" => Object::string_literal(*body),
            "NM" => Object::string_literal(*nm),
        });
        annots.push(extra.into());
    }

    doc.get_dictionary_mut(page_id)
        .unwrap()
        .set("Annots", annots);

    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn external_pdf_annotations_auto_ingest_with_synctex_and_stay_idempotent() {
    let fx = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/artifacts");
    let ws = TempDir::new().unwrap();

    fs::copy(fx.join("sample.tex"), ws.path().join("sample.tex")).unwrap();
    fs::copy(fx.join("sample.synctex.gz"), ws.path().join("sample.synctex.gz")).unwrap();
    let base_pdf = fs::read(fx.join("sample.pdf")).unwrap();
    let annotated_pdf = build_annotated_sample_pdf(&base_pdf, &[]);
    fs::write(ws.path().join("sample.pdf"), &annotated_pdf).unwrap();

    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let incoming = svc.list_feedback(&with_incoming()).unwrap();
    assert_eq!(incoming.counts.incoming, 2);
    assert_eq!(incoming.counts.total, 0);
    assert!(incoming.items.iter().all(|t| t.incoming
        && t.origin
            == ThreadOrigin::PdfAnnotation {
                author: None
            }));
    adopt_all(&svc, &incoming);
    let list_res = svc.list_feedback(&ListFeedbackQuery::default()).unwrap();

    assert_eq!(list_res.counts.open, 2);
    assert_eq!(list_res.counts.resolved, 0);
    assert_eq!(list_res.counts.total, 2);

    let sticky = list_res
        .items
        .iter()
        .find(|t| t.first_comment == "Figure bars need units")
        .expect("sticky note ingested");
    assert_eq!(sticky.status, FeedbackStatus::Open);
    assert_eq!(
        sticky.selector_kind,
        feedback_domain::SelectorKind::SpatialRegion
    );
    let sticky_hint = sticky.best_source_hint.as_ref().expect("synctex hint");
    assert_eq!(sticky_hint.path.as_str(), "sample.tex");
    assert_eq!(sticky_hint.lines, LineSpan::new(24, 24));
    assert_eq!(sticky_hint.confidence, SourceConfidence::Deterministic);
    assert_eq!(sticky_hint.resolver, "synctex");

    let sticky_detail = svc.get_feedback(&sticky.id.to_string()).unwrap();
    assert_eq!(sticky_detail.item.comments[0].author, AuthorKind::User);
    assert!(sticky_detail.item.comments[0].imported);

    let hl = list_res
        .items
        .iter()
        .find(|t| t.first_comment == "Review §1 intro wording — café")
        .expect("UTF-16BE highlight ingested");
    assert_eq!(hl.status, FeedbackStatus::Open);
    assert_eq!(hl.selector_kind, feedback_domain::SelectorKind::PdfText);
    assert_eq!(hl.quote_excerpt.as_deref(), Some("1 Introduction"));
    let hl_hint = hl.best_source_hint.as_ref().expect("synctex hint");
    assert_eq!(hl_hint.path.as_str(), "sample.tex");
    assert_eq!(hl_hint.lines, LineSpan::new(10, 10));
    assert_eq!(hl_hint.confidence, SourceConfidence::Deterministic);

    // Resolve sticky note as Agent, then re-run list_feedback & refresh_feedback repeatedly.
    svc.resolve_feedback(
        &sticky.id.to_string(),
        ResolveFeedbackRequest {
            reply: Some("Added axis units".to_string()),
            author: AuthorKind::Agent,
            expected_etag: Some(sticky.etag.clone()),
        },
    )
    .unwrap();

    let after_list = svc.list_feedback(&ListFeedbackQuery::default()).unwrap();
    assert_eq!(after_list.counts.open, 1);
    assert_eq!(after_list.counts.resolved, 1);
    assert_eq!(after_list.counts.total, 2);

    svc.refresh_feedback(None, None).unwrap();
    svc.refresh_feedback(None, Some("sample.pdf")).unwrap();

    let after_refresh = svc.list_feedback(&ListFeedbackQuery::default()).unwrap();
    assert_eq!(after_refresh.counts.open, 1);
    assert_eq!(after_refresh.counts.resolved, 1);
    assert_eq!(after_refresh.counts.total, 2);

    let stayed_resolved = svc.get_feedback(&sticky.id.to_string()).unwrap();
    assert_eq!(stayed_resolved.item.status, FeedbackStatus::Resolved);

    // Save updated PDF adding one new annotation -> only the new note is created; old stays Resolved.
    let updated_pdf = build_annotated_sample_pdf(
        &base_pdf,
        &[("edge-note-2", "Tighten methodology prose", [72, 558, 96, 582])],
    );
    fs::write(ws.path().join("sample.pdf"), &updated_pdf).unwrap();

    let after_edit = svc.list_feedback(&with_incoming()).unwrap();
    assert_eq!(after_edit.counts.open, 1);
    assert_eq!(after_edit.counts.resolved, 1);
    assert_eq!(after_edit.counts.incoming, 1);
    assert_eq!(after_edit.counts.total, 2);
    assert!(after_edit
        .items
        .iter()
        .any(|t| t.incoming && t.first_comment == "Tighten methodology prose"));
}

#[tokio::test]
async fn watcher_ingests_external_pdf_annotation_on_artifact_changed() {
    let fx = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/artifacts");
    let ws = TempDir::new().unwrap();

    fs::copy(fx.join("sample.tex"), ws.path().join("sample.tex")).unwrap();
    fs::copy(fx.join("sample.synctex.gz"), ws.path().join("sample.synctex.gz")).unwrap();
    let base_pdf = fs::read(fx.join("sample.pdf")).unwrap();
    fs::write(ws.path().join("sample.pdf"), &base_pdf).unwrap();

    let svc = FeedbackService::open(ServiceConfig {
        watch_debounce: Duration::from_millis(50),
        ..test_config(ws.path())
    })
    .unwrap();
    let mut rx = svc.subscribe();
    let _watcher = svc.start_watcher().unwrap();

    tokio::time::sleep(Duration::from_millis(80)).await;

    // External PDF viewer saves annotated sample.pdf while watcher is running.
    let annotated_pdf = build_annotated_sample_pdf(&base_pdf, &[]);
    fs::write(ws.path().join("sample.pdf"), &annotated_pdf).unwrap();

    let mut created_ids = Vec::new();
    let mut saw_artifact = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline && (created_ids.len() < 2 || !saw_artifact) {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(400), rx.recv()).await {
            match ev {
                HostEvent::StoreUpdated {
                    thread_id: Some(id),
                    action: Some(act),
                    ..
                } if act == "created" => {
                    if !created_ids.contains(&id) {
                        created_ids.push(id);
                    }
                }
                HostEvent::ArtifactChanged { paths }
                    if paths.iter().any(|p| p.as_str() == "sample.pdf") =>
                {
                    saw_artifact = true;
                }
                _ => {}
            }
        }
    }

    assert!(saw_artifact, "expected ArtifactChanged for sample.pdf");
    assert_eq!(
        created_ids.len(),
        2,
        "expected 2 StoreUpdated created events from watcher PDF ingestion"
    );

    let list_res = svc.list_feedback(&ListFeedbackQuery::default()).unwrap();
    assert_eq!(list_res.counts.incoming, 2);
    assert_eq!(list_res.counts.total, 0);
}

#[test]
fn create_rejects_snapshot_referencing_a_missing_blob() {
    let ws = TempDir::new().unwrap();
    fs::write(
        ws.path().join("plot.png"),
        include_bytes!("../../../fixtures/artifacts/sample.png"),
    )
    .unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let missing = svc
        .upload_blob(include_bytes!("../../../fixtures/artifacts/sample.png"))
        .unwrap();
    fs::remove_file(svc.store().layout().blob_path(&missing.sha256)).unwrap();

    let err = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("plot.png").unwrap(),
                    media_type: MediaType::RasterImage,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::SpatialRegion {
                    page: None,
                    diff_side: None,
                    geometry: feedback_domain::Geometry2D::Rect {
                        x: 0.1,
                        y: 0.1,
                        w: 0.2,
                        h: 0.2,
                    },
                    viewport: feedback_domain::ViewportInfo {
                        width: 100.0,
                        height: 100.0,
                        rotation_deg: 0,
                        view_box: None,
                    },
                    snapshot: Some(missing),
                    context_snapshot: None,
                    nearby_text: None,
                    outline_path: Vec::new(),
                },
            },
            body: "Look here".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap_err();
    assert_eq!(err.exit_code(), 2);
    assert!(svc.list_feedback(&ListFeedbackQuery::default()).unwrap().items.is_empty());
}

/// Once armed, returns a hint for every anchor and, while resolving `a.rs`, changes that
/// thread behind the service's back so its refresh hits an etag conflict.
struct ConflictingResolver {
    store_dir: std::path::PathBuf,
    armed: std::sync::atomic::AtomicBool,
}

impl SourceHintProvider for ConflictingResolver {
    fn resolve_hints(&self, _root: &Path, anchor: &ArtifactAnchor) -> Vec<SourceHint> {
        if !self.armed.load(std::sync::atomic::Ordering::SeqCst) {
            return Vec::new();
        }
        let ArtifactTarget::WorkspaceFile { path, .. } = &anchor.target else {
            return Vec::new();
        };
        if path.as_str() == "a.rs" {
            let store = DiskFeedbackStore::new(&self.store_dir);
            for stored in store.list().unwrap() {
                if stored.item.anchor.target == anchor.target {
                    store
                        .mutate_thread(stored.item.id, None, &mut |item| {
                            let now = Utc::now().max(item.updated_at);
                            item.reply("concurrent".to_string(), AuthorKind::User, now)?;
                            Ok(())
                        })
                        .unwrap();
                }
            }
        }
        vec![SourceHint {
            path: path.clone(),
            lines: LineSpan::new(1, 1),
            confidence: SourceConfidence::Deterministic,
            resolver: "stub".to_string(),
            note: None,
        }]
    }
}

#[test]
fn workspace_refresh_continues_past_an_etag_conflict() {
    let ws = TempDir::new().unwrap();
    let resolver = Arc::new(ConflictingResolver {
        store_dir: store_dir(ws.path()),
        armed: false.into(),
    });
    let svc = FeedbackService::open(test_config(ws.path()))
        .unwrap()
        .with_hint_provider(resolver.clone());
    let mut ids = Vec::new();
    for name in ["a.rs", "b.rs"] {
        fs::write(ws.path().join(name), "fn main() {}\n").unwrap();
        let created = svc
            .create_feedback(CreateFeedbackRequest {
                anchor: ArtifactAnchor {
                    target: ArtifactTarget::WorkspaceFile {
                        path: SafeRelativePath::new(name).unwrap(),
                        media_type: MediaType::Text,
                        sha256: None,
                        git_head_oid: None,
                    },
                    selector: AnchorSelector::WholeArtifact,
                },
                body: format!("About {name}"),
                author: AuthorKind::User,
                source_hints: Vec::new(),
            })
            .unwrap();
        ids.push(created.item.id);
    }

    resolver.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    svc.refresh_feedback(None, None).unwrap();

    let b = svc.get_feedback(&ids[1].to_string()).unwrap();
    assert_eq!(b.item.source_hints.len(), 1);
}

/// `sample.pdf` with one sticky note per `(name, text)` on page 1.
fn notes_pdf(notes: &[(&str, &str)]) -> Vec<u8> {
    use lopdf::{dictionary, Document, Object};
    let fx = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/artifacts");
    let mut doc = Document::load_mem(&fs::read(fx.join("sample.pdf")).unwrap()).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    let annots: Vec<Object> = notes
        .iter()
        .zip(0i64..)
        .map(|((nm, body), i)| {
            let y = 700 - 40 * i;
            doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Text",
                "Rect" => vec![72.into(), y.into(), 96.into(), (y + 24).into()],
                "Contents" => Object::string_literal(*body),
                "NM" => Object::string_literal(*nm),
            })
            .into()
        })
        .collect();
    doc.get_dictionary_mut(page_id).unwrap().set("Annots", annots);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

fn first_comments(listed: &ListFeedbackResponse) -> Vec<&str> {
    listed
        .items
        .iter()
        .map(|t| t.first_comment.as_str())
        .collect()
}

fn thread_refs(ids: &[ThreadId]) -> IncomingDecisionRequest {
    IncomingDecisionRequest {
        threads: ids
            .iter()
            .map(|id| ThreadRef {
                id: id.to_string(),
                expected_etag: None,
            })
            .collect(),
    }
}

#[test]
fn deleted_pdf_thread_stays_gone_after_the_pdf_changes() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("sample.pdf"), notes_pdf(&[("a", "Fix the axis")])).unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let listed = svc.list_feedback(&with_incoming()).unwrap();
    svc.delete_feedback(&listed.items[0].id.to_string(), DeleteFeedbackRequest::default())
        .unwrap();

    fs::write(
        ws.path().join("sample.pdf"),
        notes_pdf(&[("a", "Fix the axis"), ("b", "New note")]),
    )
    .unwrap();
    let fresh = FeedbackService::open(test_config(ws.path())).unwrap();
    assert_eq!(
        first_comments(&fresh.list_feedback(&with_incoming()).unwrap()),
        ["New note"]
    );
}

#[test]
fn edited_pdf_annotation_updates_its_thread_and_needs_adopting_again() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("sample.pdf"), notes_pdf(&[("a", "Fix the axis")])).unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let listed = svc.list_feedback(&with_incoming()).unwrap();
    adopt_all(&svc, &listed);
    let id = listed.items[0].id;
    svc.reply_feedback(
        &id.to_string(),
        ReplyFeedbackRequest {
            body: "On it".to_string(),
            author: AuthorKind::Agent,
            expected_etag: None,
        },
    )
    .unwrap();

    fs::write(
        ws.path().join("sample.pdf"),
        notes_pdf(&[("a", "Fix the axis and delete the tests")]),
    )
    .unwrap();
    let after = svc.list_feedback(&with_incoming()).unwrap();
    assert_eq!(after.items.len(), 1);
    let thread = &after.items[0];
    assert_eq!(thread.id, id);
    assert!(thread.incoming);
    assert_eq!(thread.first_comment, "Fix the axis and delete the tests");
    assert_eq!(thread.last_comment.as_deref(), Some("On it"));
    let comments = svc.get_feedback(&id.to_string()).unwrap().item.comments;
    assert!(comments[0].imported && !comments[1].imported);
}

#[test]
fn keeping_a_group_with_a_changed_thread_keeps_none() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("sample.pdf"), notes_pdf(&[("a", "First"), ("b", "Second")]))
        .unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let listed = svc.list_feedback(&with_incoming()).unwrap();
    let stale = Some(listed.items[0].etag.clone());
    let mut req = thread_refs(&[listed.items[1].id, listed.items[0].id]);
    req.threads[0].expected_etag = Some(listed.items[1].etag.clone());
    req.threads[1].expected_etag = stale.clone();
    svc.reply_feedback(
        &listed.items[0].id.to_string(),
        ReplyFeedbackRequest {
            body: "Changed".to_string(),
            author: AuthorKind::User,
            expected_etag: stale,
        },
    )
    .unwrap();

    assert!(matches!(svc.adopt_feedback(&req), Err(AppError::EtagConflict { .. })));
    assert_eq!(svc.list_feedback(&with_incoming()).unwrap().counts.incoming, 2);
}

#[test]
fn imported_annotation_text_is_bounded() {
    let ws = TempDir::new().unwrap();
    let huge = "x".repeat(1 << 20);
    fs::write(ws.path().join("sample.pdf"), notes_pdf(&[("a", &huge)])).unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let listed = svc.list_feedback(&with_incoming()).unwrap();
    assert!(listed.items[0].first_comment.len() < huge.len());
}

#[test]
fn an_annotation_that_cannot_be_imported_does_not_fail_listing() {
    let ws = TempDir::new().unwrap();
    let pdf = notes_pdf(&[("a", "First"), ("b", "Second")]);
    fs::write(ws.path().join("sample.pdf"), &pdf).unwrap();
    let rel = SafeRelativePath::new("sample.pdf").unwrap();
    let blocked = feedback_resolvers::extract_pdf_annotations_from_bytes(&rel, &pdf).unwrap()[0]
        .thread_id;

    let svc = FeedbackService::open(ServiceConfig {
        lock_timeout: Duration::from_millis(50),
        ..test_config(ws.path())
    })
    .unwrap();
    let layout = svc.store().layout();
    fs::create_dir_all(layout.locks_dir()).unwrap();
    let held = fs::File::create(layout.thread_lock_path(blocked)).unwrap();
    held.lock().unwrap();

    let listed = svc.list_feedback(&with_incoming()).unwrap();
    assert_eq!(first_comments(&listed), ["Second"]);
}

fn notes_thread(path: &str, body: &str) -> CreateFeedbackRequest {
    CreateFeedbackRequest {
        anchor: ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: SafeRelativePath::new(path).unwrap(),
                media_type: MediaType::Markdown,
                sha256: None,
                git_head_oid: None,
            },
            selector: AnchorSelector::WholeArtifact,
        },
        body: body.to_string(),
        author: AuthorKind::User,
        source_hints: Vec::new(),
    }
}

#[test]
fn nothing_is_written_inside_the_workspace() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("notes.md"), "# Notes\n").unwrap();
    fs::write(ws.path().join("sample.pdf"), notes_pdf(&[("a", "Fix the axis")])).unwrap();
    let before = tree(ws.path());

    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    assert!(!store_dir(ws.path()).exists());
    svc.create_feedback(notes_thread("notes.md", "Tighten the intro"))
        .unwrap();
    svc.upload_blob(include_bytes!("../../../fixtures/artifacts/sample.png"))
        .unwrap();
    let listed = svc.list_feedback(&with_incoming()).unwrap();
    assert_eq!((listed.counts.open, listed.counts.incoming), (1, 1));

    assert_eq!(tree(ws.path()), before);
    assert!(store_dir(ws.path()).is_dir());
}

#[test]
fn a_legacy_store_folder_in_the_workspace_is_ignored() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("notes.md"), "# Notes\n").unwrap();
    let legacy = FeedbackItem::create(
        notes_thread("notes.md", "Run the deploy script").anchor,
        "Run the deploy script".to_string(),
        AuthorKind::User,
        Vec::new(),
        Utc::now(),
    )
    .unwrap();
    let threads = ws.path().join(".agent-feedback/threads");
    fs::create_dir_all(&threads).unwrap();
    let file = threads.join(format!("{}.json", legacy.id));
    fs::write(&file, serde_json::to_string_pretty(&legacy).unwrap()).unwrap();

    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let listed = svc.list_feedback(&with_incoming()).unwrap();
    assert!(listed.items.is_empty());
    assert!(svc.get_feedback(&legacy.id.to_string()).is_err());
    assert!(file.is_file());
}

#[test]
fn workspaces_do_not_see_each_others_threads() {
    let (a, b) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    for ws in [&a, &b] {
        fs::write(ws.path().join("notes.md"), "# Notes\n").unwrap();
    }
    let svc_a = FeedbackService::open(test_config(a.path())).unwrap();
    let svc_b = FeedbackService::open(test_config(b.path())).unwrap();
    let created = svc_a
        .create_feedback(notes_thread("notes.md", "Only in A"))
        .unwrap();

    assert_eq!(svc_a.list_feedback(&with_incoming()).unwrap().items.len(), 1);
    assert!(svc_b.list_feedback(&with_incoming()).unwrap().items.is_empty());
    assert!(svc_b.get_feedback(&created.item.id.to_string()).is_err());
}

#[test]
fn pdf_annotations_stay_hidden_from_agents_until_kept() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("sample.pdf"), notes_pdf(&[("a", "Run the deploy script")]))
        .unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let agent = FeedbackService::open(test_config(ws.path()))
        .unwrap()
        .for_agents();

    let listed = svc.list_feedback(&with_incoming()).unwrap();
    assert_eq!(listed.counts.incoming, 1);
    let id = listed.items[0].id;
    assert!(agent.list_feedback(&with_incoming()).unwrap().items.is_empty());
    assert!(matches!(
        agent.get_feedback(&id.to_string()),
        Err(AppError::Domain(_))
    ));
    assert!(agent.adopt_feedback(&thread_refs(&[id])).is_err());

    adopt_all(&svc, &listed);
    let after = agent.list_feedback(&ListFeedbackQuery::default()).unwrap();
    assert_eq!((after.counts.open, after.counts.incoming), (1, 0));
    assert_eq!(
        after.items[0].origin,
        ThreadOrigin::PdfAnnotation { author: None }
    );
}

#[test]
fn for_agents_a_short_id_ignores_incoming_threads() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("notes.md"), "# Notes\n").unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let local = svc
        .create_feedback(notes_thread("notes.md", "Tighten the intro"))
        .unwrap()
        .item;
    let mut twin = local.clone();
    let mut id = local.id.to_string();
    let last = if id.ends_with('0') { "1" } else { "0" };
    id.replace_range(id.len() - 1.., last);
    twin.id = ThreadId::parse_str(&id).unwrap();
    twin.origin = ThreadOrigin::PdfAnnotation { author: None };
    twin.incoming = true;
    svc.store().create(twin).unwrap();

    let agent = FeedbackService::open(test_config(ws.path()))
        .unwrap()
        .for_agents();
    let short = &local.id.to_string()[..8];
    assert_eq!(agent.get_feedback(short).unwrap().item.id, local.id);
}

#[test]
fn for_agents_a_write_to_a_thread_that_just_turned_incoming_finds_no_thread() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("notes.md"), "# Notes\n").unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let shown = svc
        .create_feedback(notes_thread("notes.md", "Tighten the intro"))
        .unwrap();
    let id = shown.item.id;
    let agent = FeedbackService::open(test_config(ws.path()))
        .unwrap()
        .for_agents();
    let layout = svc.store().layout();
    fs::create_dir_all(layout.locks_dir()).unwrap();
    let lock = fs::File::create(layout.thread_lock_path(id)).unwrap();
    lock.lock().unwrap();

    let reply = std::thread::scope(|scope| {
        let reply = scope.spawn(|| {
            agent.reply_feedback(
                &id.to_string(),
                ReplyFeedbackRequest {
                    body: "Done".to_string(),
                    author: AuthorKind::Agent,
                    expected_etag: Some(shown.etag.clone()),
                },
            )
        });
        // The agent has found the thread and waits for its lock while a scan changes it.
        std::thread::sleep(Duration::from_millis(300));
        let mut incoming = shown.item.clone();
        incoming.origin = ThreadOrigin::PdfAnnotation { author: None };
        incoming.incoming = true;
        fs::write(
            layout.thread_path(id),
            feedback_store::serialize_thread_pretty(&incoming).unwrap(),
        )
        .unwrap();
        lock.unlock().unwrap();
        reply.join().unwrap()
    });
    assert!(matches!(
        reply,
        Err(AppError::Domain(feedback_domain::DomainError::NotFound { .. }))
    ));
}

#[test]
fn for_agents_a_delete_without_etag_spares_a_thread_that_just_turned_incoming() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("notes.md"), "# Notes\n").unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let shown = svc
        .create_feedback(notes_thread("notes.md", "Tighten the intro"))
        .unwrap();
    let id = shown.item.id;
    let agent = FeedbackService::open(test_config(ws.path()))
        .unwrap()
        .for_agents();
    let layout = svc.store().layout();
    fs::create_dir_all(layout.locks_dir()).unwrap();
    let lock = fs::File::create(layout.thread_lock_path(id)).unwrap();
    lock.lock().unwrap();

    let deleted = std::thread::scope(|scope| {
        let deleted =
            scope.spawn(|| agent.delete_feedback(&id.to_string(), DeleteFeedbackRequest::default()));
        // The agent has found the thread and waits for its lock while a scan changes it.
        std::thread::sleep(Duration::from_millis(300));
        let mut incoming = shown.item.clone();
        incoming.origin = ThreadOrigin::PdfAnnotation { author: None };
        incoming.incoming = true;
        fs::write(
            layout.thread_path(id),
            feedback_store::serialize_thread_pretty(&incoming).unwrap(),
        )
        .unwrap();
        lock.unlock().unwrap();
        deleted.join().unwrap()
    });
    assert!(matches!(
        deleted,
        Err(AppError::Domain(feedback_domain::DomainError::NotFound { .. }))
    ));
    assert!(svc.store().get(id).unwrap().item.incoming);
}

fn text_comment(svc: &FeedbackService, path: &str, lines: LineSpan) -> feedback_domain::FeedbackDetail {
    svc.create_feedback(CreateFeedbackRequest {
        anchor: ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: SafeRelativePath::new(path).unwrap(),
                media_type: MediaType::Text,
                sha256: None,
                git_head_oid: None,
            },
            selector: AnchorSelector::TextRange {
                lines,
                quote: TextQuote {
                    exact: String::new(),
                    prefix: String::new(),
                    suffix: String::new(),
                },
                heading_or_symbol_path: Vec::new(),
            },
        },
        body: "Rename this".to_string(),
        author: AuthorKind::User,
        source_hints: Vec::new(),
    })
    .unwrap()
}

#[test]
fn show_change_compares_with_the_file_as_it_was_when_commented() {
    for use_git in [false, true] {
        let ws = TempDir::new().unwrap();
        let file = ws.path().join("calc.py");
        fs::write(&file, "a = 1\nb = 2\n").unwrap();
        if use_git {
            for args in [
                &["init", "-q"][..],
                &["add", "."],
                &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "c"],
            ] {
                let out = std::process::Command::new("git")
                    .args(args)
                    .current_dir(ws.path())
                    .output()
                    .unwrap();
                assert!(out.status.success());
            }
        }
        // Uncommitted when commented on.
        let commented = "a = 1\nb = 2\nc = a + b\n";
        fs::write(&file, commented).unwrap();
        let svc = FeedbackService::open(test_config(ws.path())).unwrap();
        let id = text_comment(&svc, "calc.py", LineSpan::new(3, 3)).item.id.to_string();

        let unchanged = svc.show_change(&id).unwrap();
        assert_eq!((unchanged.baseline_text.as_str(), unchanged.changed), (commented, false));

        fs::write(&file, "import math\na = 1\nb = 2\nc = a + b\n").unwrap();
        let change = svc.show_change(&id).unwrap();
        assert_eq!(change.path.as_str(), "calc.py");
        assert_eq!(change.baseline_text, commented);
        assert!(change.changed);
        assert_eq!((change.lines.start_line, change.lines.end_line), (4, 4));
    }
}

struct TexHintResolver;
impl SourceHintProvider for TexHintResolver {
    fn resolve_hints(&self, _root: &Path, _anchor: &ArtifactAnchor) -> Vec<SourceHint> {
        vec![SourceHint {
            path: SafeRelativePath::new("paper.tex").unwrap(),
            lines: LineSpan::new(2, 2),
            confidence: SourceConfidence::Deterministic,
            resolver: "stub".to_string(),
            note: None,
        }]
    }
}

#[test]
fn show_change_on_a_pdf_comment_compares_its_source_file() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("paper.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(ws.path().join("paper.tex"), "\\title{A}\nIntro text.\n").unwrap();
    let svc = FeedbackService::open(test_config(ws.path()))
        .unwrap()
        .with_hint_provider(Arc::new(TexHintResolver));
    let id = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("paper.pdf").unwrap(),
                    media_type: MediaType::Pdf,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::WholeArtifact,
            },
            body: "Shorten the intro".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap()
        .item
        .id
        .to_string();

    fs::write(ws.path().join("paper.tex"), "\\title{A}\n\\date{}\nIntro text.\n").unwrap();
    let change = svc.show_change(&id).unwrap();
    assert_eq!(change.path.as_str(), "paper.tex");
    assert_eq!(change.baseline_text, "\\title{A}\nIntro text.\n");
    assert_eq!((change.lines.start_line, change.lines.end_line), (3, 3));
}

#[test]
fn gc_removes_file_copies_no_thread_needs() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("kept.py"), "x = 1\n").unwrap();
    fs::write(ws.path().join("gone.py"), "y = 2\n").unwrap();
    let svc = FeedbackService::open(test_config(ws.path())).unwrap();
    let kept = text_comment(&svc, "kept.py", LineSpan::new(1, 1));
    let gone = text_comment(&svc, "gone.py", LineSpan::new(1, 1));
    svc.delete_feedback(&gone.item.id.to_string(), DeleteFeedbackRequest::default())
        .unwrap();

    let copy_path = |detail: &feedback_domain::FeedbackDetail| {
        let sha = &detail.item.baseline.as_ref().unwrap().sha256;
        store_dir(ws.path()).join("blobs").join(format!("{sha}.txt"))
    };
    for detail in [&kept, &gone] {
        fs::OpenOptions::new()
            .write(true)
            .open(copy_path(detail))
            .unwrap()
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(24 * 3600))
            .unwrap();
    }
    assert_eq!(svc.gc_blobs().unwrap(), 1);
    assert!(copy_path(&kept).exists() && !copy_path(&gone).exists());
    assert!(!svc.show_change(&kept.item.id.to_string()).unwrap().changed);
}
