use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::time::Duration;

use chrono::Utc;
use feedback_app::{AppError, FeedbackService, ServiceConfig};
use feedback_domain::{
    AnchorDriftStatus, AnchorSelector, ArtifactAnchor, ArtifactContent, ArtifactTarget, Author,
    BulkResolveRequest, CreateFeedbackRequest, FeedbackStatus, HostEvent, LineSpan,
    ListFeedbackQuery, MarkdownBlockKind, MediaType, ResolutionDisposition, SafeRelativePath,
    Severity, Sha256Hex, SourceConfidence, SourceHint, TextQuote,
};
use feedback_store::{DiskFeedbackStore, FeedbackStore};
use pretty_assertions::assert_eq;
use tempfile::TempDir;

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
        // Fallback to NTFS directory junction which works unprivileged on Windows.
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

    let svc = FeedbackService::open(ServiceConfig::new(ws.path())).unwrap();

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

        // Even non-existent file inside an escaping symlink directory must be jailed!
        let missing_rel = SafeRelativePath::new("escape_dir/new_file.txt").unwrap();
        let err2 = svc.resolve_jailed_path(&missing_rel).unwrap_err();
        assert!(matches!(err2, AppError::PathEscape { .. }));
    }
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

    let svc = FeedbackService::open(ServiceConfig::new(ws.path())).unwrap();

    // Create 1 Open and 1 Addressed comment on src/main.rs
    let open_detail = svc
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
            body: "Open item".to_string(),
            author: Author::human("Alice"),
            severity: None,
            tags: BTreeSet::new(),
            initial_status: None,
            source_hints: Vec::new(),
        })
        .unwrap();
    let _ = open_detail;

    let to_addr = svc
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
            author: Author::human("Alice"),
            severity: None,
            tags: BTreeSet::new(),
            initial_status: None,
            source_hints: Vec::new(),
        })
        .unwrap();
    svc.address_feedback(
        &to_addr.item.id.to_string(),
        feedback_domain::AddressFeedbackRequest {
            summary: "Fixed".to_string(),
            author: Author::agent("codex"),
            commit_oid: None,
            artifact_sha256: None,
            files_touched: Vec::new(),
            expected_etag: Some(to_addr.etag),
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
                        "ignored_dir" | "node_modules" | "target" | ".git" | ".agent-feedback"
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
    assert_eq!(main_entry.addressed_count, 1);
    assert_eq!(main_entry.total_count, 2);

    let bin_artifact = svc
        .read_workspace_artifact_by_path("docs/diagram.svg")
        .unwrap();
    match bin_artifact {
        ArtifactContent::Binary {
            media_type,
            mime_type,
            raw_url,
            ..
        } => {
            assert_eq!(media_type, MediaType::Svg);
            assert_eq!(mime_type, "image/svg+xml");
            assert_eq!(raw_url, "/api/raw?path=docs%2Fdiagram.svg");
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

    let svc = FeedbackService::open(ServiceConfig::new(ws.path())).unwrap();

    // Create with empty quote; service must auto-populate TextQuote & WorkspaceFile.sha256.
    let detail = svc
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: file_rel.clone(),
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
            author: Author::human("Alice"),
            severity: Some(Severity::Major),
            tags: BTreeSet::from(["clarity".to_string()]),
            initial_status: None,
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
    assert!(matches!(
        detail.item.anchor.target,
        ArtifactTarget::WorkspaceFile {
            sha256: Some(_),
            ..
        }
    ));
    assert_eq!(
        detail.resolution.as_ref().unwrap().status,
        AnchorDriftStatus::Exact
    );

    // Insert 3 lines above the anchored block -> Shifted to lines 5..=6!
    fs::write(
        &file_abs,
        "// header 1\n// header 2\n// header 3\nfn alpha() {}\nfn target_fn() {\n    let x = 42;\n}\nfn omega() {}\n",
    )
    .unwrap();
    let shifted = svc.get_feedback(&detail.item.id.to_string()).unwrap();
    let res = shifted.resolution.unwrap();
    assert_eq!(res.status, AnchorDriftStatus::Shifted);
    match res.resolved_selector.unwrap() {
        AnchorSelector::TextRange { lines, .. } => {
            assert_eq!(lines, LineSpan::new(5, 6));
        }
        other => panic!("unexpected resolved selector: {other:?}"),
    }

    // Duplicate the block -> Ambiguous!
    fs::write(
        &file_abs,
        "// header 1\n// header 2\n// header 3\nfn alpha() {}\nfn target_fn() {\n    let x = 42;\n}\nfn target_fn() {\n    let x = 42;\n}\n",
    )
    .unwrap();
    let ambiguous = svc.get_feedback(&detail.item.id.to_string()).unwrap();
    assert_eq!(
        ambiguous.resolution.unwrap().status,
        AnchorDriftStatus::Ambiguous
    );

    // Delete file -> Detached!
    fs::remove_file(&file_abs).unwrap();
    let detached = svc.get_feedback(&detail.item.id.to_string()).unwrap();
    assert_eq!(
        detached.resolution.unwrap().status,
        AnchorDriftStatus::Detached
    );
}

#[test]
fn list_feedback_filters_counts_source_hints_and_bulk_resolve() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("paper.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(ws.path().join("paper.tex"), "\\section{Intro}\nHello world\n").unwrap();
    fs::write(ws.path().join("notes.md"), "# Notes\n\nParagraph one\n").unwrap();

    let svc = FeedbackService::open(ServiceConfig::new(ws.path())).unwrap();

    // Thread 1 on paper.pdf with source_hint -> paper.tex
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
            author: Author::human("Alice"),
            severity: Some(Severity::Blocking),
            tags: BTreeSet::from(["math".to_string()]),
            initial_status: None,
            source_hints: vec![SourceHint {
                path: SafeRelativePath::new("paper.tex").unwrap(),
                lines: LineSpan::new(2, 2),
                confidence: SourceConfidence::Deterministic,
                resolver: "synctex".to_string(),
                note: None,
            }],
        })
        .unwrap();

    // Thread 2 on notes.md addressed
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
            author: Author::human("Alice"),
            severity: Some(Severity::Minor),
            tags: BTreeSet::new(),
            initial_status: None,
            source_hints: Vec::new(),
        })
        .unwrap();

    let t2_addr = svc
        .address_feedback(
            &t2.item.id.to_string(),
            feedback_domain::AddressFeedbackRequest {
                summary: "Fixed wording".to_string(),
                author: Author::agent("codex"),
                commit_oid: None,
                artifact_sha256: None,
                files_touched: vec![SafeRelativePath::new("notes.md").unwrap()],
                expected_etag: Some(t2.etag),
            },
        )
        .unwrap();
    assert_eq!(t2_addr.item.status, FeedbackStatus::Addressed);
    let expected_notes_sha = Sha256Hex::hash_bytes(&fs::read(ws.path().join("notes.md")).unwrap());
    assert_eq!(
        t2_addr.item.addressed.as_ref().unwrap().artifact_sha256,
        Some(expected_notes_sha)
    );

    // Filter by source_hint path ("paper.tex") and status=addressed -> counts still show open=1!
    let tex_list = svc
        .list_feedback(&ListFeedbackQuery {
            path: Some("paper.tex".to_string()),
            status: Some(vec![FeedbackStatus::Addressed]),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(tex_list.counts.open, 1);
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

    // Bulk resolve defaults to status=Addressed & disposition=Fixed
    let bulk = svc
        .bulk_resolve_feedback(BulkResolveRequest {
            author: Author::human("Alice"),
            status: None,
            disposition: None,
            note: Some("Looks good".to_string()),
            thread_ids: None,
        })
        .unwrap();
    assert_eq!(bulk.resolved_count, 1);
    assert_eq!(bulk.resolved_ids, vec![t2.item.id]);

    let final_t2 = svc.get_feedback(&t2.item.id.to_string()).unwrap();
    assert_eq!(final_t2.item.status, FeedbackStatus::Resolved);
    assert_eq!(
        final_t2.item.resolved.unwrap().disposition,
        ResolutionDisposition::Fixed
    );
}

#[test]
fn init_private_and_doctor_work() {
    let ws = TempDir::new().unwrap();
    fs::create_dir_all(ws.path().join(".git/info")).unwrap();
    fs::write(ws.path().join(".git/info/exclude"), "# existing\n").unwrap();

    let svc = FeedbackService::open(ServiceConfig::new(ws.path())).unwrap();
    let init = svc.init_workspace(true).unwrap();
    assert!(init.git_exclude_updated);
    let exclude = fs::read_to_string(ws.path().join(".git/info/exclude")).unwrap();
    assert!(exclude.contains(".agent-feedback/"));

    // Idempotent second call
    let init2 = svc.init_workspace(true).unwrap();
    assert!(!init2.git_exclude_updated);

    let report = svc.doctor().unwrap();
    assert!(report.store_initialized);
    assert!(report.config_present);
    assert!(report.gitignore_present);
    assert!(report.gitattributes_present);
    assert_eq!(report.active_threads, 0);
}

#[tokio::test]
async fn watcher_broadcasts_external_store_writes_and_artifact_changes() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("hello.rs"), "fn hi() {}\n").unwrap();

    let svc = FeedbackService::open(ServiceConfig {
        watch_debounce: Duration::from_millis(50),
        ..ServiceConfig::new(ws.path())
    })
    .unwrap();
    svc.init_workspace(false).unwrap();
    let mut rx = svc.subscribe();
    let _watcher = svc.start_watcher().unwrap();

    // Give watcher thread a brief moment to register OS watch handle.
    tokio::time::sleep(Duration::from_millis(80)).await;

    // External DiskFeedbackStore writes directly to disk (simulating CLI/MCP process).
    let external_store = DiskFeedbackStore::new(svc.workspace_root());
    let ext_item = feedback_domain::FeedbackItem::create(
        feedback_domain::CreateFeedbackInput {
            id: None,
            message_id: None,
            author: Author::agent("claude"),
            body: "External note".to_string(),
            severity: None,
            tags: BTreeSet::new(),
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("hello.rs").unwrap(),
                    media_type: MediaType::Text,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::WholeArtifact,
            },
            source_hints: Vec::new(),
            initial_status: None,
        },
        Utc::now(),
    )
    .unwrap();
    let ext_id = ext_item.id;
    external_store.create(ext_item).unwrap();

    // Modify workspace file
    fs::write(ws.path().join("hello.rs"), "fn hi_v2() {}\n").unwrap();

    let mut saw_store = false;
    let mut saw_artifact = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline && (!saw_store || !saw_artifact) {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(400), rx.recv()).await {
            match ev {
                HostEvent::StoreUpdated {
                    thread_id: Some(id),
                    ..
                } if id == ext_id => {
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
}

#[tokio::test]
async fn watcher_suppresses_duplicate_self_echo_on_in_process_create() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("echo.rs"), "fn a() {}\n").unwrap();

    let svc = FeedbackService::open(ServiceConfig {
        watch_debounce: Duration::from_millis(40),
        ..ServiceConfig::new(ws.path())
    })
    .unwrap();
    svc.init_workspace(false).unwrap();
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
            author: Author::human("Alice"),
            severity: None,
            tags: BTreeSet::new(),
            initial_status: None,
            source_hints: Vec::new(),
        })
        .unwrap();

    let mut matching_events = 0usize;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(350);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(HostEvent::StoreUpdated {
            thread_id: Some(id),
            ..
        })) = tokio::time::timeout(Duration::from_millis(80), rx.recv()).await
        {
            if id == created.item.id {
                matching_events += 1;
            }
        }
    }

    assert_eq!(
        matching_events, 1,
        "expected exactly 1 StoreUpdated event (self-echo from watcher must be suppressed)"
    );
}
