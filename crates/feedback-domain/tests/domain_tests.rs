use chrono::{DateTime, Duration, TimeZone, Utc};
use feedback_domain::*;
use pretty_assertions::assert_eq;
use proptest::prelude::*;
use uuid::Uuid;

fn t0() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 11, 27, 12, 0, 0).unwrap()
}

fn text_anchor() -> ArtifactAnchor {
    ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("src/main.rs").unwrap(),
            media_type: MediaType::Text,
            sha256: Some(Sha256Hex::hash_bytes(b"fn main() {}")),
            git_head_oid: Some("deadbeef".to_string()),
        },
        selector: AnchorSelector::TextRange {
            lines: LineSpan::new(1, 1),
            quote: TextQuote {
                exact: "fn main() {}".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            heading_or_symbol_path: vec!["main".to_string()],
        },
    }
}

fn create_user_thread(now: DateTime<Utc>) -> FeedbackItem {
    FeedbackItem::create(
        text_anchor(),
        "Please handle empty input.".to_string(),
        AuthorKind::User,
        vec![],
        now,
    )
    .expect("user thread creation should succeed")
}

#[test]
fn state_machine_two_state_lifecycle_transitions() {
    let base = t0();

    // 1. User create -> Open, 1 comment
    let mut item = create_user_thread(base);
    assert_eq!(item.status, FeedbackStatus::Open);
    assert_eq!(item.comments.len(), 1);
    assert_eq!(item.comments[0].author, AuthorKind::User);
    assert_eq!(item.comments[0].body, "Please handle empty input.");

    // Agent create also starts in Open
    let agent_item = FeedbackItem::create(
        text_anchor(),
        "Potential nil deref".to_string(),
        AuthorKind::Agent,
        vec![],
        base,
    )
    .unwrap();
    assert_eq!(agent_item.status, FeedbackStatus::Open);
    assert_eq!(agent_item.comments[0].author, AuthorKind::Agent);

    // 2. Reply on Open (both User & Agent) stays Open
    item.reply(
        "Specifically empty whitespace strings.".to_string(),
        AuthorKind::User,
        base + Duration::seconds(1),
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);

    item.reply(
        "Working on a fix now.".to_string(),
        AuthorKind::Agent,
        base + Duration::seconds(2),
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert_eq!(item.comments.len(), 3);

    // 3. Agent resolves with a short reply note -> appends comment & sets Resolved
    item.resolve(
        Some("Added str::trim().is_empty() check.".to_string()),
        AuthorKind::Agent,
        base + Duration::seconds(3),
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Resolved);
    assert_eq!(item.comments.len(), 4);
    assert_eq!(item.comments[3].author, AuthorKind::Agent);
    assert_eq!(item.comments[3].body, "Added str::trim().is_empty() check.");

    // Agent reply on Resolved appends comment without reopening
    item.reply(
        "Also checked callers.".to_string(),
        AuthorKind::Agent,
        base + Duration::seconds(4),
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Resolved);
    assert_eq!(item.comments.len(), 5);

    // 4. User reply on Resolved automatically reopens to Open!
    item.reply(
        "Please also return a structured error.".to_string(),
        AuthorKind::User,
        base + Duration::seconds(5),
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert_eq!(item.comments.len(), 6);
    assert_eq!(item.comments[5].author, AuthorKind::User);

    // 5. User resolves directly without reply (None or whitespace-only) -> no new comment appended
    item.resolve(
        Some("   ".to_string()),
        AuthorKind::User,
        base + Duration::seconds(6),
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Resolved);
    assert_eq!(item.comments.len(), 6);

    // 6. Explicit reopen with optional reply
    item.reopen(
        Some("Found one edge case.".to_string()),
        AuthorKind::User,
        base + Duration::seconds(7),
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert_eq!(item.comments.len(), 7);
    assert_eq!(item.comments[6].body, "Found one edge case.");

    // Reopen without reply
    item.resolve(None, AuthorKind::Agent, base + Duration::seconds(8))
        .unwrap();
    assert_eq!(item.status, FeedbackStatus::Resolved);
    item.reopen(None, AuthorKind::Agent, base + Duration::seconds(9))
        .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert_eq!(item.comments.len(), 7);

    // Reject empty create/reply bodies and backdated timestamps
    let empty_create = FeedbackItem::create(
        text_anchor(),
        "   ".to_string(),
        AuthorKind::User,
        vec![],
        base,
    )
    .unwrap_err();
    assert_eq!(empty_create.exit_code(), 2);

    let empty_reply = item
        .reply("".to_string(), AuthorKind::User, base + Duration::seconds(10))
        .unwrap_err();
    assert_eq!(empty_reply.exit_code(), 2);

    let backdated = item
        .resolve(None, AuthorKind::User, base)
        .unwrap_err();
    assert_eq!(backdated.exit_code(), 2);

    item.validate().unwrap();
}

#[test]
fn feedback_item_validation_invariants() {
    let base = t0();
    let valid = create_user_thread(base);
    assert!(valid.validate().is_ok());

    // Wrong schema_version
    let mut bad_ver = valid.clone();
    bad_ver.schema_version = 99;
    assert!(bad_ver.validate().is_err());

    // Empty comments
    let mut empty_msgs = valid.clone();
    empty_msgs.comments.clear();
    assert!(empty_msgs.validate().is_err());

    // Out-of-order comments
    let mut unordered = valid.clone();
    unordered.comments.push(CommentMessage {
        id: MessageId::new(),
        author: AuthorKind::User,
        body: "Backdated".to_string(),
        created_at: base - Duration::seconds(10),
        extra: Default::default(),
    });
    assert!(unordered.validate().is_err());

    // Duplicate message IDs
    let mut dup_id = valid.clone();
    let first_id = dup_id.comments[0].id;
    dup_id.comments.push(CommentMessage {
        id: first_id,
        author: AuthorKind::Agent,
        body: "Dup".to_string(),
        created_at: base + Duration::seconds(1),
        extra: Default::default(),
    });
    dup_id.updated_at = base + Duration::seconds(1);
    assert!(dup_id.validate().is_err());

    // Blank comment body
    let mut blank_body = valid;
    blank_body.comments[0].body = "   ".to_string();
    assert!(blank_body.validate().is_err());
}

#[test]
fn anchor_validation_all_variants_and_failures() {
    let path_rs = SafeRelativePath::new("src/lib.rs").unwrap();
    let path_md = SafeRelativePath::new("README.md").unwrap();
    let path_pdf = SafeRelativePath::new("paper.pdf").unwrap();
    let path_png = SafeRelativePath::new("plot.png").unwrap();
    let sha = Sha256Hex::hash_bytes(b"blob");

    // 1. TextRange on Text & Markdown passes; on Pdf/Raster/GitDiffEntry fails
    assert!(text_anchor().validate().is_ok());

    let text_on_pdf = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: path_pdf.clone(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: text_anchor().selector,
    };
    assert!(text_on_pdf.validate().is_err());

    let text_on_diff = ArtifactAnchor {
        target: ArtifactTarget::GitDiffEntry {
            new_path: path_rs.clone(),
            old_path: Some(path_rs.clone()),
            change_kind: DiffChangeKind::Modified,
            basis: DiffBasis::WorkingTreeVsIndex,
            media_type: MediaType::Text,
            old_blob_oid: None,
            new_blob_oid: None,
            new_sha256: None,
        },
        selector: text_anchor().selector,
    };
    assert!(text_on_diff.validate().is_err());

    // 2. DiffRange invariants
    let diff_target = ArtifactTarget::GitDiffEntry {
        new_path: path_rs.clone(),
        old_path: Some(path_rs.clone()),
        change_kind: DiffChangeKind::Modified,
        basis: DiffBasis::WorkingTreeVsHead {
            head_oid: "abc123".to_string(),
        },
        media_type: MediaType::Text,
        old_blob_oid: None,
        new_blob_oid: None,
        new_sha256: None,
    };

    let valid_diff_new = ArtifactAnchor {
        target: diff_target.clone(),
        selector: AnchorSelector::DiffRange {
            side: DiffSide::New,
            old_lines: None,
            new_lines: Some(LineSpan::new(10, 12)),
            hunk_header: Some("@@ -10,3 +10,5 @@".to_string()),
            quote: TextQuote {
                exact: "let x = 1;".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
        },
    };
    assert!(valid_diff_new.validate().is_ok());

    // DiffRange on WorkspaceFile fails
    let diff_on_workspace = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: path_rs.clone(),
            media_type: MediaType::Text,
            sha256: None,
            git_head_oid: None,
        },
        selector: valid_diff_new.selector.clone(),
    };
    assert!(diff_on_workspace.validate().is_err());

    // DiffSide::Old with new_lines=Some fails
    let bad_diff_old = ArtifactAnchor {
        target: diff_target.clone(),
        selector: AnchorSelector::DiffRange {
            side: DiffSide::Old,
            old_lines: Some(LineSpan::new(5, 5)),
            new_lines: Some(LineSpan::new(5, 5)),
            hunk_header: None,
            quote: TextQuote {
                exact: "x".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
        },
    };
    assert!(bad_diff_old.validate().is_err());

    // DiffSide::Context missing old_lines fails
    let bad_diff_ctx = ArtifactAnchor {
        target: diff_target,
        selector: AnchorSelector::DiffRange {
            side: DiffSide::Context,
            old_lines: None,
            new_lines: Some(LineSpan::new(5, 5)),
            hunk_header: None,
            quote: TextQuote {
                exact: "x".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
        },
    };
    assert!(bad_diff_ctx.validate().is_err());

    // 3. MarkdownBlock requires MediaType::Markdown
    let valid_md = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: path_md,
            media_type: MediaType::Markdown,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::MarkdownBlock {
            heading_path: vec!["Intro".to_string()],
            block_kind: MarkdownBlockKind::Paragraph,
            block_ordinal: 0,
            quote: TextQuote {
                exact: "Hello world".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            source_lines: Some(LineSpan::new(3, 4)),
        },
    };
    assert!(valid_md.validate().is_ok());

    let md_on_text = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: path_rs,
            media_type: MediaType::Text,
            sha256: None,
            git_head_oid: None,
        },
        selector: valid_md.selector,
    };
    assert!(md_on_text.validate().is_err());

    // 4. PdfText invariants
    let vp_pdf = ViewportInfo {
        width: 612.0,
        height: 792.0,
        rotation_deg: 0,
        view_box: Some([0.0, 0.0, 612.0, 792.0]),
    };
    let valid_pdf_text = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: path_pdf.clone(),
            media_type: MediaType::Pdf,
            sha256: Some(sha.clone()),
            git_head_oid: None,
        },
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: vp_pdf,
                rects: vec![NormRect {
                    x: 0.1,
                    y: 0.2,
                    w: 0.5,
                    h: 0.05,
                }],
            }],
            quote: TextQuote {
                exact: "Theorem 1".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: vec!["1 Introduction".to_string()],
        },
    };
    assert!(valid_pdf_text.validate().is_ok());

    // Empty segments fails
    let mut bad_pdf_empty = valid_pdf_text.clone();
    if let AnchorSelector::PdfText { segments, .. } = &mut bad_pdf_empty.selector {
        segments.clear();
    }
    assert!(bad_pdf_empty.validate().is_err());

    // Page 0 fails
    let mut bad_pdf_page0 = valid_pdf_text.clone();
    if let AnchorSelector::PdfText { segments, .. } = &mut bad_pdf_page0.selector {
        segments[0].page = 0;
    }
    assert!(bad_pdf_page0.validate().is_err());

    // Out-of-bounds NormRect fails
    let mut bad_pdf_rect = valid_pdf_text;
    if let AnchorSelector::PdfText { segments, .. } = &mut bad_pdf_rect.selector {
        segments[0].rects[0] = NormRect {
            x: 0.7,
            y: 0.2,
            w: 0.5,
            h: 0.1,
        };
    }
    assert!(bad_pdf_rect.validate().is_err());

    // 5. SpatialRegion invariants
    let blob = BlobRef {
        sha256: sha.clone(),
        media_type: "image/png".to_string(),
        width: 200,
        height: 100,
        byte_size: 4096,
    };
    let valid_pdf_spatial = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: path_pdf,
            media_type: MediaType::Pdf,
            sha256: Some(sha.clone()),
            git_head_oid: None,
        },
        selector: AnchorSelector::SpatialRegion {
            page: Some(2),
            diff_side: None,
            geometry: Geometry2D::Rect {
                x: 0.25,
                y: 0.25,
                w: 0.5,
                h: 0.5,
            },
            viewport: vp_pdf,
            snapshot: Some(blob.clone()),
            context_snapshot: None,
            nearby_text: Some("Figure 2".to_string()),
            outline_path: vec![],
        },
    };
    assert!(valid_pdf_spatial.validate().is_ok());

    // PDF without page fails
    let mut pdf_missing_page = valid_pdf_spatial.clone();
    if let AnchorSelector::SpatialRegion { page, .. } = &mut pdf_missing_page.selector {
        *page = None;
    }
    assert!(pdf_missing_page.validate().is_err());

    // Raster image with page=Some(1) fails; with page=None passes
    let img_target = ArtifactTarget::WorkspaceFile {
        path: path_png,
        media_type: MediaType::RasterImage,
        sha256: Some(sha),
        git_head_oid: None,
    };
    let img_with_page = ArtifactAnchor {
        target: img_target.clone(),
        selector: valid_pdf_spatial.selector.clone(),
    };
    assert!(img_with_page.validate().is_err());

    let valid_img_pin = ArtifactAnchor {
        target: img_target,
        selector: AnchorSelector::SpatialRegion {
            page: None,
            diff_side: None,
            geometry: Geometry2D::Point { x: 0.5, y: 0.5 },
            viewport: ViewportInfo {
                width: 800.0,
                height: 600.0,
                rotation_deg: 90,
                view_box: None,
            },
            snapshot: Some(blob),
            context_snapshot: None,
            nearby_text: None,
            outline_path: vec![],
        },
    };
    assert!(valid_img_pin.validate().is_ok());

    // Invalid rotation_deg fails
    let mut bad_rot = valid_img_pin;
    if let AnchorSelector::SpatialRegion { viewport, .. } = &mut bad_rot.selector {
        viewport.rotation_deg = 45;
    }
    assert!(bad_rot.validate().is_err());
}

#[test]
fn safe_relative_path_rejects_traversal_and_platform_escapes() {
    let invalid = [
        "",
        ".",
        "..",
        "./a",
        "a/./b",
        "a/../b",
        "a/..",
        "/abs/path",
        "dir/",
        "a//b",
        "C:\\foo",
        "C:foo",
        "c:/foo/bar",
        "foo\\bar",
        "\\\\server\\share\\file",
        "//server/share/file",
        "foo\0bar",
        "foo\nbar",
    ];

    for bad in invalid {
        assert!(
            SafeRelativePath::new(bad).is_err(),
            "SafeRelativePath::new should reject {bad:?}"
        );
        assert!(
            SafeRelativePath::try_from(bad.to_string()).is_err(),
            "TryFrom<String> should reject {bad:?}"
        );
        let json = serde_json::to_string(bad).unwrap();
        assert!(
            serde_json::from_str::<SafeRelativePath>(&json).is_err(),
            "Deserialize should reject {bad:?}"
        );
    }

    let valid = [
        "README.md",
        ".gitignore",
        ".agent-feedback/threads/00000000-0000-4000-8000-000000000000.json",
        "crates/feedback-domain/src/lib.rs",
        "a..b/c.txt",
    ];
    for good in valid {
        let p = SafeRelativePath::new(good).expect("valid relative path");
        assert_eq!(p.as_str(), good);
        let roundtrip: SafeRelativePath =
            serde_json::from_str(&serde_json::to_string(&p).unwrap()).unwrap();
        assert_eq!(roundtrip, p);
    }

    // Explicit platform-lossy helper normalizes backslashes and leading ./ while still blocking escapes
    assert_eq!(
        SafeRelativePath::from_lossy_platform_path(".\\src\\main.rs")
            .unwrap()
            .as_str(),
        "src/main.rs"
    );
    assert!(SafeRelativePath::from_lossy_platform_path("..\\secret.txt").is_err());
    assert!(SafeRelativePath::from_lossy_platform_path("C:\\Windows\\win.ini").is_err());
    assert!(SafeRelativePath::from_lossy_platform_path("\\\\host\\share\\a").is_err());
}

#[test]
fn utf8_utf16_line_span_and_extract_text_quote() {
    let line = "a🚀b";
    assert_eq!(utf8_byte_to_utf16_col(line, 0).unwrap(), 0);
    assert_eq!(utf8_byte_to_utf16_col(line, 1).unwrap(), 1);
    assert!(utf8_byte_to_utf16_col(line, 2).is_err()); // mid-emoji UTF-8 byte
    assert_eq!(utf8_byte_to_utf16_col(line, 5).unwrap(), 3);
    assert_eq!(utf8_byte_to_utf16_col(line, 6).unwrap(), 4);

    assert_eq!(utf16_col_to_utf8_byte(line, 0).unwrap(), 0);
    assert_eq!(utf16_col_to_utf8_byte(line, 1).unwrap(), 1);
    assert!(utf16_col_to_utf8_byte(line, 2).is_err()); // splits UTF-16 surrogate pair
    assert_eq!(utf16_col_to_utf8_byte(line, 3).unwrap(), 5);
    assert_eq!(utf16_col_to_utf8_byte(line, 4).unwrap(), 6);
    assert!(utf16_col_to_utf8_byte(line, 5).is_err());

    let doc = "hdr café\r\npre a🚀b post\r\nend line\n";
    let span = LineSpan::with_cols(2, Some(5), 2, Some(7)); // "🚀" on line 2 (pre[4] + a[1] = 5..7)
    let quote = extract_text_quote(doc, &span, 6).unwrap();
    assert_eq!(quote.exact, "🚀");
    assert_eq!(quote.prefix, "\npre a");
    assert_eq!(quote.suffix, "b post");

    // Multi-line full-line span with CRLF
    let multi = LineSpan::new(1, 2);
    let q_multi = extract_text_quote(doc, &multi, DEFAULT_QUOTE_CONTEXT_CHARS).unwrap();
    assert_eq!(q_multi.exact, "hdr café\r\npre a🚀b post");
    assert_eq!(q_multi.prefix, "");
    assert_eq!(q_multi.suffix, "\r\nend line\n");
}

#[test]
fn short_id_formatting_and_prefix_resolution() {
    let id1 = ThreadId(Uuid::parse_str("a3f91c00-1111-4000-8000-000000000001").unwrap());
    let id2 = ThreadId(Uuid::parse_str("a3f91c99-2222-4000-8000-000000000002").unwrap());
    let id3 = ThreadId(Uuid::parse_str("b4e82d00-3333-4000-8000-000000000003").unwrap());

    assert_eq!(id1.short_id(), "a3f91c00");
    assert_eq!(id3.short_id(), "b4e82d00");

    let ids = [id1, id2, id3, id1];

    // < 6 chars rejected with ShortIdTooShort (exit code 2)
    let err_short = resolve_short_id("a3f91", ids).unwrap_err();
    assert!(matches!(
        err_short,
        DomainError::ShortIdTooShort { min_len: 6, .. }
    ));
    assert_eq!(err_short.exit_code(), 2);

    // 6-char shared prefix -> ShortIdAmbiguous (exit code 3)
    let err_ambig = resolve_short_id("A3F91C", ids).unwrap_err();
    assert!(matches!(err_ambig, DomainError::ShortIdAmbiguous { .. }));
    assert_eq!(err_ambig.exit_code(), 3);

    // 7-char prefix disambiguates (even with duplicate id1 in slice)
    assert_eq!(resolve_short_id("a3f91c0", ids).unwrap(), id1);
    // Hyphenated prefix across segment boundary
    assert_eq!(resolve_short_id("a3f91c99-2222", ids).unwrap(), id2);
    // Full UUID works
    assert_eq!(
        resolve_short_id("b4e82d00-3333-4000-8000-000000000003", ids).unwrap(),
        id3
    );

    // Valid hex prefix with zero matches -> NotFound (exit code 3)
    let err_missing = resolve_short_id("deadbeef", ids).unwrap_err();
    assert!(matches!(err_missing, DomainError::NotFound { .. }));
    assert_eq!(err_missing.exit_code(), 3);
}

#[test]
fn summary_projection_status_counts_and_host_event_wire_format() {
    let base = t0();
    let long_quote = "x".repeat(250);
    let mut item = FeedbackItem::create(
        ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: SafeRelativePath::new("src/big.rs").unwrap(),
                media_type: MediaType::Text,
                sha256: None,
                git_head_oid: None,
            },
            selector: AnchorSelector::TextRange {
                lines: LineSpan::new(1, 1),
                quote: TextQuote {
                    exact: long_quote,
                    prefix: String::new(),
                    suffix: String::new(),
                },
                heading_or_symbol_path: vec![],
            },
        },
        "Check long quote".to_string(),
        AuthorKind::User,
        vec![
            SourceHint {
                path: SafeRelativePath::new("src/a.tex").unwrap(),
                lines: LineSpan::new(4, 4),
                confidence: SourceConfidence::Heuristic,
                resolver: "heuristic".to_string(),
                note: None,
            },
            SourceHint {
                path: SafeRelativePath::new("src/b.tex").unwrap(),
                lines: LineSpan::new(9, 10),
                confidence: SourceConfidence::Deterministic,
                resolver: "synctex".to_string(),
                note: None,
            },
        ],
        base,
    )
    .unwrap();

    let etag1 = item.compute_etag().unwrap();
    let local = Provenance {
        origin: ThreadOrigin::Local,
        incoming: false,
    };
    let summary1 = FeedbackSummary::from_item(&item, etag1.clone(), None, &local);
    assert_eq!(
        summary1.quote_excerpt.as_ref().unwrap().chars().count(),
        200
    );
    assert!(summary1.quote_excerpt.as_ref().unwrap().ends_with("..."));
    assert_eq!(
        summary1.best_source_hint.as_ref().unwrap().resolver,
        "synctex"
    );
    assert_eq!(summary1.first_comment, "Check long quote");
    assert_eq!(summary1.last_comment, None);
    assert_eq!(summary1.comment_count, 1);

    item.resolve(
        Some("Fixed quote handling".to_string()),
        AuthorKind::Agent,
        base + Duration::seconds(1),
    )
    .unwrap();
    let etag2 = item.compute_etag().unwrap();
    assert_ne!(etag1, etag2);

    let summary2 = FeedbackSummary::from_item(&item, etag2.clone(), None, &local);
    assert_eq!(summary2.first_comment, "Check long quote");
    assert_eq!(summary2.last_comment.as_deref(), Some("Fixed quote handling"));
    assert_eq!(summary2.comment_count, 2);
    assert_eq!(summary2.status, FeedbackStatus::Resolved);

    assert!(summary2.awaiting_review);

    let mut counts = StatusCounts::default();
    counts.increment(&create_user_thread(base));
    counts.increment(&item);
    assert_eq!(
        counts,
        StatusCounts {
            open: 1,
            resolved: 1,
            awaiting_review: 1,
            incoming: 0,
            total: 2,
        }
    );

    let event = HostEvent::StoreUpdated {
        thread_id: Some(item.id),
        etag: Some(etag2),
        action: Some("updated".to_string()),
    };
    let json = serde_json::to_string(&event).unwrap();
    assert!(json.contains(r#""event":"store.updated""#));
    let decoded: HostEvent = serde_json::from_str(&json).unwrap();
    assert_eq!(decoded, event);
}

#[test]
fn agent_resolution_awaits_user_review_across_cycles() {
    let base = t0();
    let at = |s: i64| base + Duration::seconds(s);
    let mut item = create_user_thread(base);
    assert!(!item.awaiting_review);

    item.resolve(Some("Fixed.".to_string()), AuthorKind::Agent, at(1))
        .unwrap();
    assert!(item.awaiting_review);

    // Agent follow-up keeps it in review; user reopening clears it.
    item.reply("Also added a test.".to_string(), AuthorKind::Agent, at(2))
        .unwrap();
    assert!(item.awaiting_review);
    item.reopen(Some("Not quite.".to_string()), AuthorKind::User, at(3))
        .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert!(!item.awaiting_review);

    // Re-resolve by agent, then the user accepts by resolving.
    item.resolve(None, AuthorKind::Agent, at(4)).unwrap();
    assert!(item.awaiting_review);
    item.resolve(None, AuthorKind::User, at(5)).unwrap();
    assert_eq!(item.status, FeedbackStatus::Resolved);
    assert!(!item.awaiting_review);

    // A later agent note on the accepted thread puts it back up for review.
    item.reply("One more thing.".to_string(), AuthorKind::Agent, at(6))
        .unwrap();
    assert!(item.awaiting_review);

    // User reply on a thread under review reopens it.
    item.reply("Why?".to_string(), AuthorKind::User, at(7)).unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert!(!item.awaiting_review);

    // A thread the user resolves directly never awaits review.
    let mut own = create_user_thread(base);
    own.resolve(None, AuthorKind::User, at(1)).unwrap();
    assert!(!own.awaiting_review);
}

#[test]
fn thread_files_without_awaiting_review_load_as_accepted() {
    let mut item = create_user_thread(t0());
    item.resolve(None, AuthorKind::User, t0()).unwrap();
    let json = serde_json::to_string_pretty(&item).unwrap();
    assert!(!json.contains("awaiting_review"));

    let loaded: FeedbackItem = serde_json::from_str(&json).unwrap();
    assert_eq!(loaded.status, FeedbackStatus::Resolved);
    assert!(!loaded.awaiting_review);
    assert!(loaded.validate().is_ok());
}

#[test]
fn sha256_validation_diff_hunk_and_external_artifact() {
    let expected = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    let digest = Sha256Hex::hash_bytes(b"hello");
    assert_eq!(digest.as_str(), expected);

    // Reject uppercase, wrong length, or non-hex on Deserialize and FromStr
    assert!(expected.to_uppercase().parse::<Sha256Hex>().is_err());
    assert!("abcd".parse::<Sha256Hex>().is_err());
    let bad_json = format!("\"{}\"", expected.to_uppercase());
    assert!(serde_json::from_str::<Sha256Hex>(&bad_json).is_err());

    // DiffSide::Hunk & ExternalArtifact validation
    let hunk_anchor = ArtifactAnchor {
        target: ArtifactTarget::GitDiffEntry {
            new_path: SafeRelativePath::new("src/new.rs").unwrap(),
            old_path: Some(SafeRelativePath::new("src/old.rs").unwrap()),
            change_kind: DiffChangeKind::Renamed,
            basis: DiffBasis::CommitRange {
                base_oid: "1111".to_string(),
                head_oid: "2222".to_string(),
                base_ref: Some("main".to_string()),
                head_ref: Some("feat".to_string()),
            },
            media_type: MediaType::Text,
            old_blob_oid: None,
            new_blob_oid: None,
            new_sha256: Some(digest.clone()),
        },
        selector: AnchorSelector::DiffRange {
            side: DiffSide::Hunk,
            old_lines: None,
            new_lines: None,
            hunk_header: Some("@@ -1,3 +1,4 @@".to_string()),
            quote: TextQuote {
                exact: "+added".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
        },
    };
    assert!(hunk_anchor.validate().is_ok());

    let ext_anchor = ArtifactAnchor {
        target: ArtifactTarget::ExternalArtifact {
            display_name: "reference.pdf".to_string(),
            original_path_hint: Some("/tmp/reference.pdf".to_string()),
            media_type: MediaType::Pdf,
            sha256: digest,
        },
        selector: AnchorSelector::WholeArtifact,
    };
    assert!(ext_anchor.validate().is_ok());
}

proptest! {
    #[test]
    fn prop_utf8_utf16_roundtrip_on_char_boundaries(line in "[^\\r\\n]{0,64}") {
        for (byte_idx, _) in line.char_indices() {
            let col = utf8_byte_to_utf16_col(&line, byte_idx).unwrap();
            let roundtrip = utf16_col_to_utf8_byte(&line, col).unwrap();
            prop_assert_eq!(roundtrip, byte_idx);
        }
        let end_col = utf8_byte_to_utf16_col(&line, line.len()).unwrap();
        prop_assert_eq!(utf16_col_to_utf8_byte(&line, end_col).unwrap(), line.len());
    }

    #[test]
    fn prop_sha256_hash_always_valid_lowercase_hex(bytes in proptest::collection::vec(any::<u8>(), 0..256)) {
        let digest = Sha256Hex::hash_bytes(&bytes);
        prop_assert_eq!(digest.as_str().len(), 64);
        prop_assert!(Sha256Hex::parse(digest.as_str()).is_ok());
    }
}

#[test]
fn trust_record_vouches_only_for_recorded_content() {
    let id = ThreadId::new();
    let written = Sha256Hex::hash_bytes(b"written here");
    let changed = Sha256Hex::hash_bytes(b"changed by someone else");
    let mut record = TrustRecord::default();

    let unknown = record.provenance(id, &written);
    assert_eq!(unknown.origin, ThreadOrigin::Repository);
    assert!(unknown.incoming);

    record.vouch(id, ThreadOrigin::Local, written.clone());
    assert!(!record.provenance(id, &written).incoming);
    assert!(record.provenance(id, &changed).incoming);

    // A write by this installation keeps trust only from content the record vouched for.
    record.advance(id, &changed, Sha256Hex::hash_bytes(b"laundered"));
    assert!(record.provenance(id, &written).origin.is_local());

    let pdf = ThreadOrigin::PdfAnnotation {
        author: Some("Reviewer".to_string()),
    };
    record.vouch(id, pdf.clone(), written.clone());
    assert!(record.provenance(id, &written).incoming);
    record.adopt(id, written.clone());
    assert_eq!(
        record.provenance(id, &written),
        Provenance {
            origin: pdf,
            incoming: false
        }
    );

    record.dismiss(id);
    assert!(record.is_dismissed(id));
    assert!(record.provenance(id, &written).incoming);
}
