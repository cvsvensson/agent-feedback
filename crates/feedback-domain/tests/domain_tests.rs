use std::collections::BTreeSet;

use chrono::{DateTime, Duration, TimeZone, Utc};
use feedback_domain::*;
use pretty_assertions::assert_eq;
use proptest::prelude::*;
use uuid::Uuid;

fn t0() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 11, 27, 12, 0, 0).unwrap()
}

fn human() -> Author {
    Author::Human {
        name: "Alice".to_string(),
        email: Some("alice@example.com".to_string()),
        role: Some(HumanRole::Author),
    }
}

fn agent() -> Author {
    Author::Agent {
        name: "claude-code".to_string(),
        model: Some("claude-sonnet".to_string()),
        session_id: Some("sess-1".to_string()),
    }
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

fn create_human_thread(now: DateTime<Utc>) -> FeedbackItem {
    FeedbackItem::create(
        CreateFeedbackInput {
            id: None,
            message_id: None,
            author: human(),
            body: "Please handle empty input.".to_string(),
            severity: Some(Severity::Major),
            tags: BTreeSet::from(["bug".to_string()]),
            anchor: text_anchor(),
            source_hints: vec![],
            initial_status: None,
        },
        now,
    )
    .expect("human thread creation should succeed")
}

#[test]
fn state_machine_full_table_and_two_step_verification() {
    let base = t0();
    let cfg = StateMachineConfig::default();

    // Row 1: Human Create -> Open
    let mut item = create_human_thread(base);
    assert_eq!(item.status, FeedbackStatus::Open);
    assert!(item.addressed.is_none());
    assert!(item.resolved.is_none());
    assert_eq!(item.messages.len(), 1);
    assert!(matches!(item.messages[0].kind, MessageKind::Comment { .. }));

    // Row 1b: Human Create cannot start in NeedsClarification/Addressed/Resolved
    for bad_status in [
        FeedbackStatus::NeedsClarification,
        FeedbackStatus::Addressed,
        FeedbackStatus::Resolved,
    ] {
        let err = FeedbackItem::create(
            CreateFeedbackInput {
                id: None,
                message_id: None,
                author: human(),
                body: "Bad initial status".to_string(),
                severity: None,
                tags: BTreeSet::new(),
                anchor: text_anchor(),
                source_hints: vec![],
                initial_status: Some(bad_status),
            },
            base,
        )
        .unwrap_err();
        assert!(matches!(err, DomainError::InvalidStateTransition { .. }));
        assert_eq!(err.exit_code(), 5);
    }

    // Row 2: Agent Create defaults to NeedsClarification, or explicit Open
    let agent_default = FeedbackItem::create(
        CreateFeedbackInput {
            id: None,
            message_id: None,
            author: agent(),
            body: "Should I also update tests?".to_string(),
            severity: Some(Severity::Question),
            tags: BTreeSet::new(),
            anchor: text_anchor(),
            source_hints: vec![],
            initial_status: None,
        },
        base,
    )
    .unwrap();
    assert_eq!(agent_default.status, FeedbackStatus::NeedsClarification);

    let agent_open = FeedbackItem::create(
        CreateFeedbackInput {
            id: None,
            message_id: None,
            author: agent(),
            body: "Self-review issue".to_string(),
            severity: None,
            tags: BTreeSet::new(),
            anchor: text_anchor(),
            source_hints: vec![],
            initial_status: Some(FeedbackStatus::Open),
        },
        base,
    )
    .unwrap();
    assert_eq!(agent_open.status, FeedbackStatus::Open);

    let agent_bad = FeedbackItem::create(
        CreateFeedbackInput {
            id: None,
            message_id: None,
            author: agent(),
            body: "Cannot start addressed".to_string(),
            severity: None,
            tags: BTreeSet::new(),
            anchor: text_anchor(),
            source_hints: vec![],
            initial_status: Some(FeedbackStatus::Addressed),
        },
        base,
    )
    .unwrap_err();
    assert!(matches!(
        agent_bad,
        DomainError::InvalidStateTransition { .. }
    ));

    // Row 3: Open + Human/Agent Reply -> Open
    item.apply(
        FeedbackCommand::Reply {
            message_id: None,
            author: human(),
            body: "Added detail".to_string(),
        },
        base + Duration::seconds(1),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);

    item.apply(
        FeedbackCommand::Reply {
            message_id: None,
            author: agent(),
            body: "Looking into it".to_string(),
        },
        base + Duration::seconds(2),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);

    // Row 4: Open + Agent RequestClarification -> NeedsClarification
    item.apply(
        FeedbackCommand::RequestClarification {
            message_id: None,
            author: agent(),
            question: "Should empty input return Ok or Err?".to_string(),
        },
        base + Duration::seconds(3),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::NeedsClarification);
    assert!(matches!(
        item.messages.last().unwrap().kind,
        MessageKind::ClarificationRequested { .. }
    ));

    // Row 6: NeedsClarification + Human Reply -> automatically re-enters Open
    item.apply(
        FeedbackCommand::Reply {
            message_id: None,
            author: human(),
            body: "Return Err(InvalidInput).".to_string(),
        },
        base + Duration::seconds(4),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);

    // Row 5: Open + Agent Address -> Addressed
    item.apply(
        FeedbackCommand::Address {
            message_id: None,
            author: agent(),
            summary: "Added empty check".to_string(),
            commit_oid: Some("abc1234".to_string()),
            artifact_sha256: Some(Sha256Hex::hash_bytes(b"v2")),
            files_touched: vec![SafeRelativePath::new("src/main.rs").unwrap()],
        },
        base + Duration::seconds(5),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Addressed);
    assert_eq!(
        item.addressed.as_ref().unwrap().summary,
        "Added empty check"
    );

    // Row 10: Addressed + Agent Address -> updates AddressedInfo
    item.apply(
        FeedbackCommand::Address {
            message_id: None,
            author: agent(),
            summary: "Added empty check + unit test".to_string(),
            commit_oid: Some("def5678".to_string()),
            artifact_sha256: None,
            files_touched: vec![SafeRelativePath::new("src/main.rs").unwrap()],
        },
        base + Duration::seconds(6),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Addressed);
    assert_eq!(
        item.addressed.as_ref().unwrap().summary,
        "Added empty check + unit test"
    );

    // Row 9a: Addressed + Human Reply -> clears addressed and returns to Open
    item.apply(
        FeedbackCommand::Reply {
            message_id: None,
            author: human(),
            body: "Still missing whitespace-only check.".to_string(),
        },
        base + Duration::seconds(7),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert!(item.addressed.is_none());

    // Row 7: NeedsClarification + Agent Address -> Addressed
    item.apply(
        FeedbackCommand::RequestClarification {
            message_id: None,
            author: agent(),
            question: "Should tabs count as whitespace?".to_string(),
        },
        base + Duration::seconds(8),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::NeedsClarification);

    item.apply(
        FeedbackCommand::Address {
            message_id: None,
            author: agent(),
            summary: "Used str::trim().is_empty()".to_string(),
            commit_oid: None,
            artifact_sha256: None,
            files_touched: vec![],
        },
        base + Duration::seconds(9),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Addressed);

    // Row 9b: Addressed + Human Reopen -> clears addressed and returns to Open
    item.apply(
        FeedbackCommand::Reopen {
            message_id: None,
            author: human(),
            reason: Some("Need one more test".to_string()),
        },
        base + Duration::seconds(10),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert!(item.addressed.is_none());

    // Address again then Row 8: Addressed + Human Resolve -> Resolved
    item.apply(
        FeedbackCommand::Address {
            message_id: None,
            author: agent(),
            summary: "Added test".to_string(),
            commit_oid: None,
            artifact_sha256: None,
            files_touched: vec![],
        },
        base + Duration::seconds(11),
        cfg,
    )
    .unwrap();

    item.apply(
        FeedbackCommand::Resolve {
            message_id: None,
            author: human(),
            disposition: ResolutionDisposition::Fixed,
            note: Some("Verified!".to_string()),
        },
        base + Duration::seconds(12),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Resolved);
    assert!(item.addressed.is_none()); // Preserved in `messages`, cleared from active `addressed`
    assert_eq!(
        item.resolved.as_ref().unwrap().disposition,
        ResolutionDisposition::Fixed
    );

    // Row 11a: Resolved + Human Reopen -> clears resolved & addressed, returns to Open
    item.apply(
        FeedbackCommand::Reopen {
            message_id: None,
            author: human(),
            reason: Some("Regression noticed".to_string()),
        },
        base + Duration::seconds(13),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert!(item.addressed.is_none());
    assert!(item.resolved.is_none());

    // Re-resolve then Row 11b: Resolved + Human Reply -> clears resolved & addressed, returns to Open
    item.apply(
        FeedbackCommand::Resolve {
            message_id: None,
            author: human(),
            disposition: ResolutionDisposition::WontFix,
            note: None,
        },
        base + Duration::seconds(14),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Resolved);

    item.apply(
        FeedbackCommand::Reply {
            message_id: None,
            author: human(),
            body: "Actually let's revisit this.".to_string(),
        },
        base + Duration::seconds(15),
        cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Open);
    assert!(item.addressed.is_none());
    assert!(item.resolved.is_none());
    item.validate().unwrap();
}

#[test]
fn state_machine_agent_resolve_and_resolved_mutation_guards() {
    let base = t0();
    let default_cfg = StateMachineConfig {
        allow_agent_resolve: false,
    };
    let allow_cfg = StateMachineConfig {
        allow_agent_resolve: true,
    };

    // Row 12: Agent Resolve rejected with UnauthorizedActor in Open, NeedsClarification, Addressed, Resolved
    for initial_status in [
        FeedbackStatus::Open,
        FeedbackStatus::NeedsClarification,
        FeedbackStatus::Addressed,
        FeedbackStatus::Resolved,
    ] {
        let mut item = create_human_thread(base);
        match initial_status {
            FeedbackStatus::Open => {}
            FeedbackStatus::NeedsClarification => item
                .apply(
                    FeedbackCommand::RequestClarification {
                        message_id: None,
                        author: agent(),
                        question: "Q?".to_string(),
                    },
                    base + Duration::seconds(1),
                    default_cfg,
                )
                .unwrap(),
            FeedbackStatus::Addressed => item
                .apply(
                    FeedbackCommand::Address {
                        message_id: None,
                        author: agent(),
                        summary: "Done".to_string(),
                        commit_oid: None,
                        artifact_sha256: None,
                        files_touched: vec![],
                    },
                    base + Duration::seconds(1),
                    default_cfg,
                )
                .unwrap(),
            FeedbackStatus::Resolved => item
                .apply(
                    FeedbackCommand::Resolve {
                        message_id: None,
                        author: human(),
                        disposition: ResolutionDisposition::Fixed,
                        note: None,
                    },
                    base + Duration::seconds(1),
                    default_cfg,
                )
                .unwrap(),
        }

        let err = item
            .apply(
                FeedbackCommand::Resolve {
                    message_id: None,
                    author: agent(),
                    disposition: ResolutionDisposition::Fixed,
                    note: None,
                },
                base + Duration::seconds(2),
                default_cfg,
            )
            .unwrap_err();
        assert!(
            matches!(err, DomainError::UnauthorizedActor { .. }),
            "expected UnauthorizedActor for status {initial_status:?}, got {err:?}"
        );
        assert_eq!(err.exit_code(), 5);
    }

    // With allow_agent_resolve=true, agent CAN resolve Open/NeedsClarification/Addressed
    let mut item = create_human_thread(base);
    item.apply(
        FeedbackCommand::Resolve {
            message_id: None,
            author: agent(),
            disposition: ResolutionDisposition::Obsolete,
            note: Some("Allowed by config".to_string()),
        },
        base + Duration::seconds(1),
        allow_cfg,
    )
    .unwrap();
    assert_eq!(item.status, FeedbackStatus::Resolved);

    // Row 13: Once Resolved, Agent cannot perform ANY mutation (even with allow_agent_resolve=true!)
    let agent_mutations = vec![
        FeedbackCommand::Reply {
            message_id: None,
            author: agent(),
            body: "Reply".to_string(),
        },
        FeedbackCommand::RequestClarification {
            message_id: None,
            author: agent(),
            question: "Q?".to_string(),
        },
        FeedbackCommand::Address {
            message_id: None,
            author: agent(),
            summary: "Fix".to_string(),
            commit_oid: None,
            artifact_sha256: None,
            files_touched: vec![],
        },
        FeedbackCommand::Reopen {
            message_id: None,
            author: agent(),
            reason: Some("Try resurrect".to_string()),
        },
        FeedbackCommand::Resolve {
            message_id: None,
            author: agent(),
            disposition: ResolutionDisposition::Fixed,
            note: None,
        },
    ];
    for cmd in agent_mutations {
        let err = item
            .apply(cmd, base + Duration::seconds(2), allow_cfg)
            .unwrap_err();
        assert!(
            matches!(err, DomainError::InvalidStateTransition { .. }),
            "expected InvalidStateTransition on Resolved item, got {err:?}"
        );
        assert_eq!(err.exit_code(), 5);
    }

    // MCP `reopen_feedback` allows Agent to reopen NeedsClarification & Addressed
    let mut clar = create_human_thread(base);
    clar.apply(
        FeedbackCommand::RequestClarification {
            message_id: None,
            author: agent(),
            question: "Q?".to_string(),
        },
        base + Duration::seconds(1),
        default_cfg,
    )
    .unwrap();
    clar.apply(
        FeedbackCommand::Reopen {
            message_id: None,
            author: agent(),
            reason: Some("Figured it out".to_string()),
        },
        base + Duration::seconds(2),
        default_cfg,
    )
    .unwrap();
    assert_eq!(clar.status, FeedbackStatus::Open);

    clar.apply(
        FeedbackCommand::Address {
            message_id: None,
            author: agent(),
            summary: "Fixed".to_string(),
            commit_oid: None,
            artifact_sha256: None,
            files_touched: vec![],
        },
        base + Duration::seconds(3),
        default_cfg,
    )
    .unwrap();
    clar.apply(
        FeedbackCommand::Reopen {
            message_id: None,
            author: agent(),
            reason: Some("Need to revise fix".to_string()),
        },
        base + Duration::seconds(4),
        default_cfg,
    )
    .unwrap();
    assert_eq!(clar.status, FeedbackStatus::Open);
    assert!(clar.addressed.is_none());
}

#[test]
fn feedback_item_validation_invariants() {
    let base = t0();
    let valid = create_human_thread(base);
    assert!(valid.validate().is_ok());

    // Wrong schema_version
    let mut bad_ver = valid.clone();
    bad_ver.schema_version = 99;
    assert!(bad_ver.validate().is_err());

    // Empty messages
    let mut empty_msgs = valid.clone();
    empty_msgs.messages.clear();
    assert!(empty_msgs.validate().is_err());

    // Out-of-order messages
    let mut unordered = valid.clone();
    unordered.messages.push(ThreadMessage {
        id: MessageId::new(),
        author: human(),
        created_at: base - Duration::seconds(10),
        kind: MessageKind::Comment {
            body: "Backdated".to_string(),
        },
    });
    assert!(unordered.validate().is_err());

    // addressed.is_some() != (status == Addressed)
    let mut stray_addressed = valid.clone();
    stray_addressed.addressed = Some(AddressedInfo {
        summary: "Stray".to_string(),
        commit_oid: None,
        artifact_sha256: None,
        files_touched: vec![],
        addressed_by: agent(),
        addressed_at: base,
    });
    assert!(stray_addressed.validate().is_err());

    let mut missing_addressed = valid.clone();
    missing_addressed.status = FeedbackStatus::Addressed;
    assert!(missing_addressed.validate().is_err());

    // resolved.is_some() != (status == Resolved)
    let mut stray_resolved = valid.clone();
    stray_resolved.resolved = Some(ResolvedInfo {
        disposition: ResolutionDisposition::Fixed,
        note: None,
        resolved_by: human(),
        resolved_at: base,
    });
    assert!(stray_resolved.validate().is_err());

    let mut missing_resolved = valid.clone();
    missing_resolved.status = FeedbackStatus::Resolved;
    assert!(missing_resolved.validate().is_err());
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
fn summary_projection_and_host_event_wire_format() {
    let base = t0();
    let long_quote = "x".repeat(250);
    let mut item = FeedbackItem::create(
        CreateFeedbackInput {
            id: None,
            message_id: None,
            author: human(),
            body: "Check long quote".to_string(),
            severity: Some(Severity::Blocking),
            tags: BTreeSet::from(["perf".to_string()]),
            anchor: ArtifactAnchor {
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
            source_hints: vec![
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
            initial_status: None,
        },
        base,
    )
    .unwrap();

    let etag1 = item.compute_etag().unwrap();
    let summary = FeedbackSummary::from_item(&item, etag1.clone(), None);
    assert_eq!(summary.quote_excerpt.as_ref().unwrap().chars().count(), 200);
    assert!(summary.quote_excerpt.as_ref().unwrap().ends_with("..."));
    assert_eq!(
        summary.best_source_hint.as_ref().unwrap().resolver,
        "synctex"
    );

    item.apply(
        FeedbackCommand::Address {
            message_id: None,
            author: agent(),
            summary: "Fixed".to_string(),
            commit_oid: None,
            artifact_sha256: None,
            files_touched: vec![],
        },
        base + Duration::seconds(1),
        StateMachineConfig::default(),
    )
    .unwrap();
    let etag2 = item.compute_etag().unwrap();
    assert_ne!(etag1, etag2);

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
fn sha256_validation_soft_delete_and_patch_bundle_roundtrip() {
    let base = t0();
    let expected = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    let digest = Sha256Hex::hash_bytes(b"hello");
    assert_eq!(digest.as_str(), expected);

    // Reject uppercase, wrong length, or non-hex on Deserialize and FromStr
    assert!(expected.to_uppercase().parse::<Sha256Hex>().is_err());
    assert!("abcd".parse::<Sha256Hex>().is_err());
    let bad_json = format!("\"{}\"", expected.to_uppercase());
    assert!(serde_json::from_str::<Sha256Hex>(&bad_json).is_err());

    let mut item = create_human_thread(base);
    item.soft_delete(base + Duration::seconds(1)).unwrap();
    let err = item
        .apply(
            FeedbackCommand::Reply {
                message_id: None,
                author: human(),
                body: "After delete".to_string(),
            },
            base + Duration::seconds(2),
            StateMachineConfig::default(),
        )
        .unwrap_err();
    assert!(matches!(err, DomainError::NotFound { .. }));
    assert_eq!(err.exit_code(), 3);

    // DiffSide::Hunk & ExternalArtifact validation + FeedbackPatchBundle roundtrip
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
            sha256: digest.clone(),
        },
        selector: AnchorSelector::WholeArtifact,
    };
    assert!(ext_anchor.validate().is_ok());

    let new_item = create_human_thread(base);
    let mut tips = std::collections::BTreeMap::new();
    tips.insert(new_item.id, new_item.messages[0].id);
    let mut blobs = std::collections::BTreeMap::new();
    blobs.insert(digest, "iVBORw0KGgo=".to_string());

    let bundle = FeedbackPatchBundle {
        schema_version: CURRENT_SCHEMA_VERSION,
        bundle_id: Uuid::new_v4(),
        exported_at: base,
        base_thread_tips: tips,
        new_threads: vec![new_item],
        thread_patches: vec![ThreadPatch {
            thread_id: ThreadId::new(),
            appended_messages: vec![],
            added_tags: BTreeSet::from(["external".to_string()]),
        }],
        blobs,
    };
    let bundle_json = serde_json::to_string_pretty(&bundle).unwrap();
    let bundle_roundtrip: FeedbackPatchBundle = serde_json::from_str(&bundle_json).unwrap();
    assert_eq!(bundle_roundtrip, bundle);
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
