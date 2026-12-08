use std::fs;
use std::path::Path;

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, Geometry2D, LineSpan, MarkdownBlockKind,
    MediaType, NormRect, PdfPageHighlight, SafeRelativePath, Sha256Hex, SourceConfidence,
    TextQuote, ViewportInfo,
};
use feedback_resolvers::{
    ArtifactScratch, bp_to_sp, sample_points_for_geometry, sp_to_bp, unrotate_norm_point, unrotate_norm_rect,
    parse_markdown_blocks, HeuristicTextResolver, MarkdownDomResolver, MarkdownQuartoResolver, PdfPointBp,
    ResolverPipeline, SourceResolver, SyncTeXResolver, TypstResolver, TEX_SP_PER_BP,
};
use pretty_assertions::assert_eq;
use tempfile::TempDir;

fn fixtures_dir() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("fixtures")
        .join("artifacts")
}

fn letter_viewport(rotation_deg: u16) -> ViewportInfo {
    match rotation_deg {
        90 | 270 => ViewportInfo {
            width: 792.0,
            height: 612.0,
            rotation_deg,
            view_box: None,
        },
        _ => ViewportInfo {
            width: 612.0,
            height: 792.0,
            rotation_deg,
            view_box: None,
        },
    }
}

#[test]
fn coords_unrotate_all_four_rotations_and_convert_sp_bp() {
    assert!((TEX_SP_PER_BP - 65_781.76).abs() < 1e-6);
    assert!((bp_to_sp(72.0) - 4_736_286.72).abs() < 1e-3);
    assert!((sp_to_bp(4_736_287.0) - 72.0).abs() < 1e-4);

    // 0 deg: visual (nx, ny) -> (nx * 612, ny * 792)
    let p0 = unrotate_norm_point(0.25, 0.50, &letter_viewport(0)).unwrap();
    assert!((p0.x - 153.0).abs() < 1e-9);
    assert!((p0.y - 396.0).abs() < 1e-9);

    // 90 deg CW: visual top-right (1, 0) corresponds to canonical top-left (0, 0).
    let vp90 = letter_viewport(90);
    let tl90 = unrotate_norm_point(1.0, 0.0, &vp90).unwrap();
    assert!(tl90.x.abs() < 1e-9 && tl90.y.abs() < 1e-9);
    // Visual bottom-left (0, 1) corresponds to canonical bottom-right (612, 792).
    let br90 = unrotate_norm_point(0.0, 1.0, &vp90).unwrap();
    assert!((br90.x - 612.0).abs() < 1e-9 && (br90.y - 792.0).abs() < 1e-9);

    // 180 deg: visual (1, 1) -> canonical (0, 0).
    let tl180 = unrotate_norm_point(1.0, 1.0, &letter_viewport(180)).unwrap();
    assert!(tl180.x.abs() < 1e-9 && tl180.y.abs() < 1e-9);

    // 270 deg CW: visual bottom-left (0, 1) -> canonical top-left (0, 0).
    let vp270 = letter_viewport(270);
    let tl270 = unrotate_norm_point(0.0, 1.0, &vp270).unwrap();
    assert!(tl270.x.abs() < 1e-9 && tl270.y.abs() < 1e-9);
    // Visual top-left (0, 0) -> canonical top-right (612, 0).
    let tr270 = unrotate_norm_point(0.0, 0.0, &vp270).unwrap();
    assert!((tr270.x - 612.0).abs() < 1e-9 && tr270.y.abs() < 1e-9);

    // Rect unrotation + 5-point sample.
    let rect = NormRect {
        x: 0.1,
        y: 0.2,
        w: 0.4,
        h: 0.3,
    };
    let bp_rect = unrotate_norm_rect(&rect, &letter_viewport(0)).unwrap();
    assert!((bp_rect.x_min - 61.2).abs() < 1e-9);
    assert!((bp_rect.y_min - 158.4).abs() < 1e-9);
    assert!((bp_rect.x_max - 306.0).abs() < 1e-9);
    assert!((bp_rect.y_max - 396.0).abs() < 1e-9);

    let pts = sample_points_for_geometry(
        &Geometry2D::Rect {
            x: rect.x,
            y: rect.y,
            w: rect.w,
            h: rect.h,
        },
        &letter_viewport(0),
    )
    .unwrap();
    assert_eq!(pts.len(), 5);
    assert!((pts[0].x - 0.3 * 612.0).abs() < 1e-9);
    assert!((pts[0].y - 0.35 * 792.0).abs() < 1e-9);
    let _: PdfPointBp = pts[0];
}

#[test]
fn synctex_resolver_never_runs_commands_from_a_crafted_synctex_file() {
    let tmp = TempDir::new().unwrap();
    fs::copy(fixtures_dir().join("sample.pdf"), tmp.path().join("t.pdf")).unwrap();
    let synctex = "SyncTeX Version:1\n\
        Input:1:../x.tex & echo pwned> injected.txt & echo\n\
        Output:pdf\nMagnification:1000\nUnit:1\nX Offset:0\nY Offset:0\nContent:\n!210\n{1\n\
        [1,3:4736286,48462072:30785863,43725786,0\n\
        [1,3:4736286,46889208:3278626,42152922,0\n\
        (1,2:4736286,5391646:3278626,455111,0\n\
        x1,2:6210849,5391646\ng1,2:6429302,5391646\nx1,2:6902618,5391646\n\
        )\n]\n]\n!488\n}1\n!8\nPostamble:\nCount:8\n!23\nPost scriptum:\n";
    fs::write(tmp.path().join("t.synctex"), synctex).unwrap();

    let anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("t.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::SpatialRegion {
            page: Some(1),
            diff_side: None,
            geometry: Geometry2D::Rect {
                x: 75.0 / 612.0,
                y: 70.0 / 792.0,
                w: 10.0 / 612.0,
                h: 10.0 / 792.0,
            },
            viewport: letter_viewport(0),
            snapshot: None,
            context_snapshot: None,
            nearby_text: None,
            outline_path: Vec::new(),
        },
    };
    SyncTeXResolver::new().resolve(tmp.path(), &anchor, &ArtifactScratch::default()).unwrap();
    assert!(!tmp.path().join("injected.txt").exists());
}

#[test]
fn synctex_resolver_maps_sample_pdf_text_and_figure_to_sample_tex() {
    let resolver = SyncTeXResolver::new();
    let workspace = fixtures_dir();
    let vp0 = letter_viewport(0);

    // 1) Heading "1 Introduction" at (x=72..212, y_top=97..113) -> line 10 in sample.tex.
    let heading_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: vp0,
                rects: vec![NormRect {
                    x: 72.0 / 612.0,
                    y: 97.0 / 792.0,
                    w: 140.0 / 612.0,
                    h: 16.0 / 792.0,
                }],
            }],
            quote: TextQuote {
                exact: "1 Introduction".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: vec!["1 Introduction".into()],
        },
    };
    let hints = resolver.resolve(&workspace, &heading_anchor, &ArtifactScratch::default()).unwrap();
    assert_eq!(hints.len(), 1);
    assert_eq!(hints[0].path.as_str(), "sample.tex");
    assert_eq!(hints[0].lines, LineSpan::new(10, 10));
    assert_eq!(hints[0].confidence, SourceConfidence::Deterministic);
    assert_eq!(hints[0].resolver, "synctex");

    // 2) SpatialRegion inside figure chart box (126..486, y_top=342..462) -> line 24 (`\begin{figure}`).
    let figure_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::SpatialRegion {
            page: Some(1),
            diff_side: None,
            geometry: Geometry2D::Rect {
                x: 160.0 / 612.0,
                y: 360.0 / 792.0,
                w: 200.0 / 612.0,
                h: 60.0 / 792.0,
            },
            viewport: vp0,
            snapshot: None,
            context_snapshot: None,
            nearby_text: Some("Throughput Bar Chart Placeholder".to_string()),
            outline_path: vec!["1.1 Methodology".into()],
        },
    };
    let fig_hints = resolver
        .resolve(&workspace, &figure_anchor, &ArtifactScratch::default())
        .unwrap();
    assert_eq!(fig_hints.len(), 1);
    assert_eq!(fig_hints[0].path.as_str(), "sample.tex");
    assert_eq!(fig_hints[0].lines, LineSpan::new(24, 24));
    assert_eq!(fig_hints[0].confidence, SourceConfidence::Deterministic);

    // 3) Figure caption at (196..416, y_top=474..487) -> line 27 (`\caption{...}`).
    let caption_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::SpatialRegion {
            page: Some(1),
            diff_side: None,
            geometry: Geometry2D::Point {
                x: 280.0 / 612.0,
                y: 481.0 / 792.0,
            },
            viewport: vp0,
            snapshot: None,
            context_snapshot: None,
            nearby_text: Some("Figure 1: Throughput across batch sizes".to_string()),
            outline_path: Vec::new(),
        },
    };
    let cap_hints = resolver
        .resolve(&workspace, &caption_anchor, &ArtifactScratch::default())
        .unwrap();
    assert_eq!(cap_hints.len(), 1);
    assert_eq!(cap_hints[0].lines, LineSpan::new(27, 27));

    // 4) Rotated 90° CW viewport for "1 Introduction" (`x_bp=142, y_bp=110`):
    // Under 90° CW rotation (W=792, H=612), `x_bp = ny * H` and `y_bp = (1 - nx) * W`,
    // so visual point is `(nx = 1 - 110/792, ny = 142/612)`.
    let rotated_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::SpatialRegion {
            page: Some(1),
            diff_side: None,
            geometry: Geometry2D::Point {
                x: 1.0 - (110.0 / 792.0),
                y: 142.0 / 612.0,
            },
            viewport: letter_viewport(90),
            snapshot: None,
            context_snapshot: None,
            nearby_text: None,
            outline_path: Vec::new(),
        },
    };
    let rot_hints = resolver
        .resolve(&workspace, &rotated_anchor, &ArtifactScratch::default())
        .unwrap();
    assert_eq!(rot_hints.len(), 1);
    assert_eq!(rot_hints[0].lines, LineSpan::new(10, 10));

    // 5) Default pipeline prioritizes SyncTeX (Deterministic) over Typst/Heuristic on fixtures dir.
    let pipeline = ResolverPipeline::default_pipeline();
    let pipe_hints = pipeline.resolve_hints(&workspace, &heading_anchor);
    assert_eq!(pipe_hints.len(), 1);
    assert_eq!(pipe_hints[0].resolver, "synctex");
    assert_eq!(pipe_hints[0].confidence, SourceConfidence::Deterministic);
}

#[test]
fn typst_resolver_matches_quotes_with_inline_code_and_figure_captions() {
    let dir = TempDir::new().unwrap();
    let fx = fixtures_dir();
    fs::copy(fx.join("sample.pdf"), dir.path().join("sample.pdf")).unwrap();
    fs::copy(fx.join("sample.typ"), dir.path().join("sample.typ")).unwrap();

    let resolver = TypstResolver::new();
    let vp0 = letter_viewport(0);

    // 1) Quote spanning inline raw markup (`addressed`) in line 27 of sample.typ.
    let quote_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: vp0,
                rects: vec![NormRect {
                    x: 0.1,
                    y: 0.65,
                    w: 0.7,
                    h: 0.03,
                }],
            }],
            quote: TextQuote {
                exact: "Agents transition open threads to addressed with a concise summary and artifact digest.".to_string(),
                prefix: "Verification Loop ".to_string(),
                suffix: " Human reviewers".to_string(),
            },
            outline_path: vec!["1.2 Verification Loop".into()],
        },
    };
    let hints = resolver.resolve(dir.path(), &quote_anchor, &ArtifactScratch::default()).unwrap();
    assert_eq!(hints.len(), 1);
    assert_eq!(hints[0].path.as_str(), "sample.typ");
    assert_eq!(hints[0].lines, LineSpan::new(27, 27));
    assert_eq!(hints[0].confidence, SourceConfidence::High);
    assert_eq!(hints[0].resolver, "typst");

    // 2) SpatialRegion nearby_text matching `#figure` caption -> lines 18..=23.
    let fig_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::SpatialRegion {
            page: Some(1),
            diff_side: None,
            geometry: Geometry2D::Rect {
                x: 0.22,
                y: 0.45,
                w: 0.50,
                h: 0.12,
            },
            viewport: vp0,
            snapshot: None,
            context_snapshot: None,
            nearby_text: Some("Figure 1: Throughput across batch sizes".to_string()),
            outline_path: vec!["1.1 Methodology".into()],
        },
    };
    let fig_hints = resolver.resolve(dir.path(), &fig_anchor, &ArtifactScratch::default()).unwrap();
    assert_eq!(fig_hints.len(), 1);
    assert_eq!(fig_hints[0].path.as_str(), "sample.typ");
    assert_eq!(fig_hints[0].lines, LineSpan::new(18, 23));

    // 3) `#include` discovery via `typst.toml` entrypoint.
    let multi_dir = TempDir::new().unwrap();
    fs::write(multi_dir.path().join("paper.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(
        multi_dir.path().join("typst.toml"),
        "[package]\nname = \"paper\"\nentrypoint = \"src/main.typ\"\n",
    )
    .unwrap();
    fs::create_dir_all(multi_dir.path().join("src")).unwrap();
    fs::write(
        multi_dir.path().join("src/main.typ"),
        "= Root\n\n#include \"sec2.typ\"\n",
    )
    .unwrap();
    fs::write(
        multi_dir.path().join("src/sec2.typ"),
        "== Section Two\n\nIncluded Typst section paragraph for verification.\n",
    )
    .unwrap();

    let inc_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("paper.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: vp0,
                rects: vec![NormRect {
                    x: 0.1,
                    y: 0.2,
                    w: 0.5,
                    h: 0.04,
                }],
            }],
            quote: TextQuote {
                exact: "Included Typst section paragraph for verification.".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: Vec::new(),
        },
    };
    let inc_hints = resolver
        .resolve(multi_dir.path(), &inc_anchor, &ArtifactScratch::default())
        .unwrap();
    assert_eq!(inc_hints.len(), 1);
    assert_eq!(inc_hints[0].path.as_str(), "src/sec2.typ");
    assert_eq!(inc_hints[0].lines, LineSpan::new(3, 3));
}

#[test]
fn markdown_quarto_and_dom_resolvers_strip_frontmatter_and_citations() {
    let fx = fixtures_dir();
    let dom = MarkdownDomResolver::new();
    let quarto = MarkdownQuartoResolver::new();

    // 1) MarkdownDomResolver on sample.md with source_lines present -> Deterministic.
    let md_dom_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.md").unwrap(),
            media_type: MediaType::Markdown,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::MarkdownBlock {
            heading_path: vec!["Architecture".into(), "Overview".into()],
            block_kind: MarkdownBlockKind::Paragraph,
            block_ordinal: 0,
            quote: TextQuote {
                exact: "Every thread lives in its own deterministic JSON file under `.agent-feedback/threads/` so parallel branches merge cleanly.".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            source_lines: Some(LineSpan::new(7, 7)),
        },
    };
    let dom_hints = dom.resolve(&fx, &md_dom_anchor, &ArtifactScratch::default()).unwrap();
    assert_eq!(dom_hints.len(), 1);
    assert_eq!(dom_hints[0].lines, LineSpan::new(7, 7));
    assert_eq!(dom_hints[0].confidence, SourceConfidence::Deterministic);
    assert_eq!(dom_hints[0].resolver, "markdown_dom");

    // 2) MarkdownQuartoResolver on sample.md when source_lines is None -> recovers line 23!
    let md_no_lines_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("sample.md").unwrap(),
            media_type: MediaType::Markdown,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::MarkdownBlock {
            heading_path: vec![
                "Architecture".into(),
                "Overview".into(),
                "Details".into(),
            ],
            block_kind: MarkdownBlockKind::Paragraph,
            block_ordinal: 1,
            quote: TextQuote {
                exact: "For attention mechanisms and multi-document retrieval context, see [@vaswani2017].".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            source_lines: None,
        },
    };
    let md_hints = quarto.resolve(&fx, &md_no_lines_anchor, &ArtifactScratch::default()).unwrap();
    assert_eq!(md_hints.len(), 1);
    assert_eq!(md_hints[0].path.as_str(), "sample.md");
    assert_eq!(md_hints[0].lines, LineSpan::new(23, 23));
    assert_eq!(md_hints[0].confidence, SourceConfidence::High);

    // 3) Compiled Quarto PDF -> `.qmd` with YAML frontmatter + Pandoc citation stripped.
    let qmd_dir = TempDir::new().unwrap();
    fs::write(qmd_dir.path().join("report.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(
        qmd_dir.path().join("report.qmd"),
        "---\ntitle: \"Quarto Report\"\nformat: pdf\n---\n\n# Results\n\nTransformer baselines [@vaswani2017] remain competitive on long context.\n",
    )
    .unwrap();
    let pdf_to_qmd_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("report.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: letter_viewport(0),
                rects: vec![NormRect {
                    x: 0.1,
                    y: 0.2,
                    w: 0.6,
                    h: 0.04,
                }],
            }],
            quote: TextQuote {
                exact: "Transformer baselines remain competitive on long context.".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: vec!["Results".into()],
        },
    };
    let qmd_hints = quarto
        .resolve(qmd_dir.path(), &pdf_to_qmd_anchor, &ArtifactScratch::default())
        .unwrap();
    assert_eq!(qmd_hints.len(), 1);
    assert_eq!(qmd_hints[0].path.as_str(), "report.qmd");
    assert_eq!(qmd_hints[0].lines, LineSpan::new(8, 8));
    assert_eq!(qmd_hints[0].confidence, SourceConfidence::High);
}

#[test]
fn markdown_block_ordinal_counts_blocks_across_the_document() {
    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join("doc.md"), "# A\n\n# B\n\nb0\n\nb1\n\nb2\n").unwrap();
    // The viewer numbers `# A`, `# B`, `b0`, ... as 0, 1, 2, ...
    let anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("doc.md").unwrap(),
            media_type: MediaType::Markdown,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::MarkdownBlock {
            heading_path: vec!["B".into()],
            block_kind: MarkdownBlockKind::Paragraph,
            block_ordinal: 2,
            quote: TextQuote {
                exact: String::new(),
                prefix: String::new(),
                suffix: String::new(),
            },
            source_lines: None,
        },
    };
    let hints = MarkdownQuartoResolver::new()
        .resolve(dir.path(), &anchor, &ArtifactScratch::default())
        .unwrap();
    assert_eq!(hints.len(), 1);
    assert_eq!(hints[0].lines, LineSpan::new(5, 5));
}

#[test]
fn markdown_blocks_skip_leading_front_matter_only() {
    // Same document as the viewer's front-matter test in packages/feedback-ui.
    let text = "---\ntitle: T\n---\n\n# A\n\n---\nb\n\nc\n\n---\n";
    let blocks: Vec<_> = parse_markdown_blocks(text)
        .iter()
        .map(|b| (b.kind, b.ordinal, b.lines.start_line))
        .collect();
    use MarkdownBlockKind::*;
    assert_eq!(
        blocks,
        vec![
            (Heading, 0, 5),
            (ThematicBreak, 1, 7),
            (Paragraph, 2, 8),
            (Paragraph, 3, 10),
            (ThematicBreak, 4, 12),
        ]
    );
}

#[test]
fn heuristic_resolver_and_pipeline_handle_unrelated_and_non_stem_sources() {
    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join("compiled.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(
        dir.path().join("appendix.rst"),
        "Appendix\n========\n\nDeterministic artifact digests eliminate silent anchor drift across edits.\n",
    )
    .unwrap();

    let pipeline = ResolverPipeline::default_pipeline();

    // 1) Heuristic fallback finds non-stem `.rst` file via ResolverPipeline.
    let anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("compiled.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: letter_viewport(0),
                rects: vec![NormRect {
                    x: 0.1,
                    y: 0.2,
                    w: 0.6,
                    h: 0.04,
                }],
            }],
            quote: TextQuote {
                exact: "Deterministic artifact digests eliminate silent anchor drift across edits."
                    .to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: Vec::new(),
        },
    };
    let hints = pipeline.resolve_hints(dir.path(), &anchor);
    assert_eq!(hints.len(), 1);
    assert_eq!(hints[0].path.as_str(), "appendix.rst");
    assert_eq!(hints[0].lines, LineSpan::new(4, 4));
    assert_eq!(hints[0].confidence, SourceConfidence::Heuristic);
    assert_eq!(hints[0].resolver, "heuristic");

    // 2) A PDF with unrelated text returns `[]` cleanly.
    let heuristic = HeuristicTextResolver::new();
    let external_anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("unrelated-paper.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: Some(Sha256Hex::hash_bytes(b"unrelated-pdf")),
            git_head_oid: None,
        },
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: letter_viewport(0),
                rects: vec![NormRect {
                    x: 0.1,
                    y: 0.1,
                    w: 0.4,
                    h: 0.04,
                }],
            }],
            quote: TextQuote {
                exact: "Quantum chromodynamics lattice renormalization group equations."
                    .to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: Vec::new(),
        },
    };
    assert!(heuristic
        .resolve(dir.path(), &external_anchor, &ArtifactScratch::default())
        .unwrap()
        .is_empty());
    assert!(pipeline.resolve_hints(dir.path(), &external_anchor).is_empty());
}

#[test]
fn heuristic_resolver_gives_no_hint_on_weak_evidence() {
    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join("reviewed.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(
        dir.path().join("CHECKLIST.md"),
        "# Checklist\n\n- Open the PDF. It shows a highlight on \"1 Introduction\".\n",
    )
    .unwrap();
    let sentence = "Deterministic artifact digests eliminate silent anchor drift across edits.";
    for name in ["a.md", "b.md"] {
        fs::write(dir.path().join(name), format!("{sentence}\n")).unwrap();
    }
    let pdf_quote = |exact: &str| ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("reviewed.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: letter_viewport(0),
                rects: vec![NormRect {
                    x: 0.1,
                    y: 0.1,
                    w: 0.3,
                    h: 0.03,
                }],
            }],
            quote: TextQuote {
                exact: exact.to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: Vec::new(),
        },
    };
    let heuristic = HeuristicTextResolver::new();

    // A short heading-like quote that an unrelated file happens to contain.
    let scratch = ArtifactScratch::default();
    assert_eq!(heuristic.resolve(dir.path(), &pdf_quote("1 Introduction"), &scratch).unwrap(), vec![]);
    // A long quote found equally well in two files.
    assert_eq!(heuristic.resolve(dir.path(), &pdf_quote(sentence), &scratch).unwrap(), vec![]);
}

#[test]
fn pdf_annots_extracts_sticky_notes_utf16be_highlights_and_handles_rotations() {
    use feedback_resolvers::{
        extract_pdf_annotations_from_bytes, PdfAnnotationSubtype,
    };
    use lopdf::{dictionary, encode_utf16_be, Document, Object, StringFormat};

    // 1) Load sample.pdf and attach native markup + non-markup annotations via lopdf.
    let sample_bytes = fs::read(fixtures_dir().join("sample.pdf")).unwrap();
    let mut doc = Document::load_mem(&sample_bytes).unwrap();
    let page_id = *doc.get_pages().get(&1).expect("page 1 exists");

    // Sticky note inside figure chart box (126..486, y_top=342..462 => y_bl=330..450).
    let sticky_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "Rect" => vec![160.into(), 372.into(), 184.into(), 396.into()],
        "Contents" => Object::string_literal("Check bar chart scaling"),
        "NM" => Object::string_literal("note-fig-1"),
    });

    // Highlight over "1 Introduction" (x=72..212, y_bl=676..696) with UTF-16BE BOM FE FF /Contents.
    let mut utf16_bytes = Vec::new();
    let utf16_comment = "Clarify §1 — \"Introduction\" scope!";
    encode_utf16_be(utf16_comment, &mut utf16_bytes);
    let highlight_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Highlight",
        "Rect" => vec![72.into(), 676.into(), 212.into(), 696.into()],
        "QuadPoints" => vec![
            72.into(), 696.into(),
            212.into(), 696.into(),
            72.into(), 676.into(),
            212.into(), 676.into(),
        ],
        "Contents" => Object::String(utf16_bytes, StringFormat::Hexadecimal),
        "NM" => Object::string_literal("hl-intro-1"),
    });

    // FreeText using XHTML /RC fallback when /Contents is absent.
    let freetext_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "FreeText",
        "Rect" => vec![72.into(), 200.into(), 260.into(), 230.into()],
        "RC" => Object::string_literal(
            "<body xmlns=\"http://www.w3.org/1999/xhtml\"><p>Verify &amp; tighten <b>summary</b></p></body>",
        ),
    });

    // Non-markup & empty decorative annotations that MUST be skipped.
    let link_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Link",
        "Rect" => vec![72.into(), 700.into(), 200.into(), 720.into()],
        "Contents" => Object::string_literal("https://example.com"),
    });
    let popup_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Popup",
        "Rect" => vec![200.into(), 372.into(), 320.into(), 450.into()],
        "Contents" => Object::string_literal("Popup mirror"),
        "Parent" => sticky_id,
    });
    let widget_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Widget",
        "Rect" => vec![72.into(), 100.into(), 150.into(), 120.into()],
        "Contents" => Object::string_literal("Form field"),
    });
    let empty_hl_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Highlight",
        "Rect" => vec![72.into(), 530.into(), 250.into(), 550.into()],
        "Contents" => Object::string_literal("   "),
        "Subj" => Object::string_literal("Highlight"),
    });

    doc.get_dictionary_mut(page_id).unwrap().set(
        "Annots",
        vec![
            sticky_id.into(),
            highlight_id.into(),
            freetext_id.into(),
            link_id.into(),
            popup_id.into(),
            widget_id.into(),
            empty_hl_id.into(),
        ],
    );

    let mut pdf_out = Vec::new();
    doc.save_to(&mut pdf_out).unwrap();

    let rel = SafeRelativePath::new("sample.pdf").unwrap();
    let extracted = extract_pdf_annotations_from_bytes(&rel, &pdf_out).unwrap();
    assert_eq!(extracted.len(), 3, "expected 3 commented markup annotations");

    // Verify deterministic ThreadId across repeated parses.
    let extracted_again = extract_pdf_annotations_from_bytes(&rel, &pdf_out).unwrap();
    assert_eq!(extracted[0].thread_id, extracted_again[0].thread_id);
    assert_eq!(extracted[1].thread_id, extracted_again[1].thread_id);
    assert_eq!(extracted[2].thread_id, extracted_again[2].thread_id);
    assert_ne!(extracted[0].thread_id, extracted[1].thread_id);

    // Sticky note -> SpatialRegion + deterministic SyncTeX resolution to sample.tex:24.
    let sticky = &extracted[0];
    assert_eq!(sticky.subtype, PdfAnnotationSubtype::Text);
    assert_eq!(sticky.page, 1);
    assert_eq!(sticky.comments, ["Check bar chart scaling"]);
    match &sticky.anchor.selector {
        AnchorSelector::SpatialRegion {
            page,
            geometry: Geometry2D::Rect { x, y, w, h },
            viewport,
            ..
        } => {
            assert_eq!(*page, Some(1));
            assert_eq!(viewport.rotation_deg, 0);
            assert!((viewport.width - 612.0).abs() < 1e-6);
            assert!((viewport.height - 792.0).abs() < 1e-6);
            assert!((*x - 160.0 / 612.0).abs() < 1e-6);
            assert!((*y - (792.0 - 396.0) / 792.0).abs() < 1e-6);
            assert!((*w - 24.0 / 612.0).abs() < 1e-6);
            assert!((*h - 24.0 / 792.0).abs() < 1e-6);
        }
        other => panic!("expected SpatialRegion for sticky note, got {other:?}"),
    }

    // Highlight -> UTF-16BE decoded body + PdfText("1 Introduction") + SyncTeX sample.tex:10.
    let hl = &extracted[1];
    assert_eq!(hl.subtype, PdfAnnotationSubtype::Highlight);
    assert_eq!(hl.comments, [utf16_comment]);
    match &hl.anchor.selector {
        AnchorSelector::PdfText { segments, quote, .. } => {
            assert_eq!(segments.len(), 1);
            assert_eq!(segments[0].page, 1);
            assert_eq!(quote.exact, "1 Introduction");
            let r = segments[0].rects[0];
            assert!((r.x - 72.0 / 612.0).abs() < 1e-6);
            assert!((r.y - (792.0 - 696.0) / 792.0).abs() < 1e-6);
            assert!((r.w - 140.0 / 612.0).abs() < 1e-6);
            assert!((r.h - 20.0 / 792.0).abs() < 1e-6);
        }
        other => panic!("expected PdfText for highlight, got {other:?}"),
    }

    // FreeText -> stripped XML from /RC.
    let ft = &extracted[2];
    assert_eq!(ft.subtype, PdfAnnotationSubtype::FreeText);
    assert_eq!(ft.comments, ["Verify & tighten summary"]);

    let synctex = SyncTeXResolver::new();
    let fx = fixtures_dir();
    let sticky_hints = synctex.resolve(&fx, &sticky.anchor, &ArtifactScratch::default()).unwrap();
    assert_eq!(sticky_hints.len(), 1);
    assert_eq!(sticky_hints[0].path.as_str(), "sample.tex");
    assert_eq!(sticky_hints[0].lines, LineSpan::new(24, 24));
    assert_eq!(sticky_hints[0].confidence, SourceConfidence::Deterministic);

    let hl_hints = synctex.resolve(&fx, &hl.anchor, &ArtifactScratch::default()).unwrap();
    assert_eq!(hl_hints.len(), 1);
    assert_eq!(hl_hints[0].path.as_str(), "sample.tex");
    assert_eq!(hl_hints[0].lines, LineSpan::new(10, 10));
    assert_eq!(hl_hints[0].confidence, SourceConfidence::Deterministic);

    // 2) Verify inherited /MediaBox + /Rotate 90 coordinate normalization round-trip.
    let mut rot_doc = Document::with_version("1.7");
    let pages_id = rot_doc.new_object_id();
    let rot_annot_id = rot_doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Square",
        "Rect" => vec![72.into(), 672.into(), 172.into(), 692.into()],
        "Contents" => Object::string_literal("Rotated box"),
    });
    let rot_page_id = rot_doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "Annots" => vec![rot_annot_id.into()],
    });
    rot_doc.objects.insert(
        pages_id,
        dictionary! {
            "Type" => "Pages",
            "Kids" => vec![rot_page_id.into()],
            "Count" => 1,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Rotate" => 90,
        }
        .into(),
    );
    let catalog_id = rot_doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    rot_doc.trailer.set("Root", catalog_id);

    let mut rot_bytes = Vec::new();
    rot_doc.save_to(&mut rot_bytes).unwrap();
    let rot_extracted = extract_pdf_annotations_from_bytes(&rel, &rot_bytes).unwrap();
    assert_eq!(rot_extracted.len(), 1);
    match &rot_extracted[0].anchor.selector {
        AnchorSelector::SpatialRegion {
            geometry: Geometry2D::Rect { x, y, w, h },
            viewport,
            ..
        } => {
            assert_eq!(viewport.rotation_deg, 90);
            assert!((viewport.width - 792.0).abs() < 1e-6);
            assert!((viewport.height - 612.0).abs() < 1e-6);
            let round_trip = unrotate_norm_rect(
                &NormRect {
                    x: *x,
                    y: *y,
                    w: *w,
                    h: *h,
                },
                viewport,
            )
            .unwrap();
            assert!((round_trip.x_min - 72.0).abs() < 1e-6);
            assert!((round_trip.y_min - 100.0).abs() < 1e-6);
            assert!((round_trip.x_max - 172.0).abs() < 1e-6);
            assert!((round_trip.y_max - 120.0).abs() < 1e-6);
        }
        other => panic!("expected SpatialRegion for rotated square, got {other:?}"),
    }
}

/// `sample.pdf` with page 1's `/Annots` set to the annotations `add` creates.
fn sample_pdf_with_annots(
    add: impl FnOnce(&mut lopdf::Document) -> Vec<lopdf::Object>,
) -> Vec<u8> {
    let sample_bytes = fs::read(fixtures_dir().join("sample.pdf")).unwrap();
    let mut doc = lopdf::Document::load_mem(&sample_bytes).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    let annots = add(&mut doc);
    doc.get_dictionary_mut(page_id).unwrap().set("Annots", annots);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

fn sticky_note(nm: &str, body: &str, rect: [i64; 4]) -> lopdf::Dictionary {
    use lopdf::{dictionary, Object};
    dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "Rect" => rect.iter().map(|v| Object::Integer(*v)).collect::<Vec<_>>(),
        "Contents" => Object::string_literal(body),
        "NM" => Object::string_literal(nm),
        "T" => Object::string_literal("Reviewer"),
    }
}

#[test]
fn pdf_annots_skip_hidden_annotations() {
    use feedback_resolvers::extract_pdf_annotations_from_bytes;
    let pdf = sample_pdf_with_annots(|doc| {
        let mut hidden = sticky_note("hidden", "Hidden instruction", [72, 500, 96, 524]);
        hidden.set("F", 2);
        let mut no_view = sticky_note("no-view", "Invisible instruction", [72, 400, 96, 424]);
        no_view.set("F", 32);
        let shown = sticky_note("shown", "Visible note", [72, 300, 96, 324]);
        vec![
            doc.add_object(hidden).into(),
            doc.add_object(no_view).into(),
            doc.add_object(shown).into(),
        ]
    });
    let rel = SafeRelativePath::new("sample.pdf").unwrap();
    let extracted = extract_pdf_annotations_from_bytes(&rel, &pdf).unwrap();
    let bodies: Vec<_> = extracted.iter().map(|a| a.comments.clone()).collect();
    assert_eq!(bodies, vec![vec!["Visible note".to_string()]]);
    assert_eq!(extracted[0].author.as_deref(), Some("Reviewer"));
}

#[test]
fn pdf_annots_attach_reader_replies_to_their_parent() {
    use feedback_resolvers::extract_pdf_annotations_from_bytes;
    use lopdf::Object;
    let pdf = sample_pdf_with_annots(|doc| {
        let parent = doc.add_object(sticky_note("parent", "Fix the axis", [72, 500, 96, 524]));
        let mut reply = sticky_note("reply", "Also the legend", [72, 500, 96, 524]);
        reply.set("IRT", Object::Reference(parent));
        let reply = doc.add_object(reply);
        let mut reply_to_reply = sticky_note("reply-2", "Agreed", [72, 500, 96, 524]);
        reply_to_reply.set("IRT", Object::Reference(reply));
        let reply_to_reply = doc.add_object(reply_to_reply);
        vec![parent.into(), reply.into(), reply_to_reply.into()]
    });
    let rel = SafeRelativePath::new("sample.pdf").unwrap();
    let extracted = extract_pdf_annotations_from_bytes(&rel, &pdf).unwrap();
    assert_eq!(extracted.len(), 1);
    assert_eq!(
        extracted[0].comments,
        ["Fix the axis", "Also the legend", "Agreed"]
    );
}

#[test]
fn pdf_annots_keep_identity_when_a_named_annotation_is_edited_or_moved() {
    use feedback_resolvers::extract_pdf_annotations_from_bytes;
    let rel = SafeRelativePath::new("sample.pdf").unwrap();
    let extract = |body: &str, rect: [i64; 4]| {
        let pdf = sample_pdf_with_annots(|doc| {
            vec![doc.add_object(sticky_note("note-1", body, rect)).into()]
        });
        extract_pdf_annotations_from_bytes(&rel, &pdf).unwrap().remove(0)
    };
    let original = extract("Fix the axis", [72, 500, 96, 524]);
    let edited = extract("Fix the axis label", [72, 500, 96, 524]);
    let moved = extract("Fix the axis", [200, 300, 224, 324]);
    assert_eq!(edited.thread_id, original.thread_id);
    assert_eq!(moved.thread_id, original.thread_id);
}

#[test]
fn pdf_annots_bound_file_size_and_annotation_count() {
    use feedback_resolvers::{
        extract_pdf_annotations_from_bytes, MAX_ANNOTATIONS_PER_PDF, MAX_PDF_BYTES,
    };
    let rel = SafeRelativePath::new("big.pdf").unwrap();
    let oversized = vec![b' '; MAX_PDF_BYTES as usize + 1];
    assert!(extract_pdf_annotations_from_bytes(&rel, &oversized).is_err());

    let pdf = sample_pdf_with_annots(|doc| {
        (0..=MAX_ANNOTATIONS_PER_PDF)
            .map(|i| {
                let note = sticky_note(&format!("n{i}"), &format!("Note {i}"), [72, 500, 96, 524]);
                doc.add_object(note).into()
            })
            .collect()
    });
    let rel = SafeRelativePath::new("sample.pdf").unwrap();
    let extracted = extract_pdf_annotations_from_bytes(&rel, &pdf).unwrap();
    assert_eq!(extracted.len(), MAX_ANNOTATIONS_PER_PDF);
}

#[test]
fn pdf_annots_bound_highlight_rects() {
    use feedback_domain::MAX_HIGHLIGHT_RECTS;
    use feedback_resolvers::extract_pdf_annotations_from_bytes;
    use lopdf::{dictionary, Object};
    let pdf = sample_pdf_with_annots(|doc| {
        let quad = [72, 696, 212, 696, 72, 676, 212, 676].map(Object::Integer);
        let quads: Vec<Object> = std::iter::repeat_n(quad, 2 * MAX_HIGHLIGHT_RECTS)
            .flatten()
            .collect();
        let quads = doc.add_object(quads);
        let highlight = doc.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Highlight",
            "Rect" => vec![72.into(), 676.into(), 212.into(), 696.into()],
            "QuadPoints" => quads,
            "Contents" => Object::string_literal("Many quads"),
        });
        vec![highlight.into()]
    });
    let rel = SafeRelativePath::new("sample.pdf").unwrap();
    let extracted = extract_pdf_annotations_from_bytes(&rel, &pdf).unwrap();
    let AnchorSelector::PdfText { segments, .. } = &extracted[0].anchor.selector else {
        panic!("expected a PDF text highlight");
    };
    let rects: usize = segments.iter().map(|s| s.rects.len()).sum();
    assert!((1..=MAX_HIGHLIGHT_RECTS).contains(&rects));
}

#[test]
fn workspace_named_paths_outside_the_root_are_rejected_before_resolving_links() {
    use feedback_resolvers::util::jail_external_or_rel_path;
    let ws = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    fs::create_dir_all(ws.path().join("sub")).unwrap();
    fs::write(ws.path().join("sub/main.tex"), "x").unwrap();
    // An outside link into the workspace is only followed by resolving it on disk.
    let link = outside.path().join("link");
    let linked = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(ws.path().join("sub"), &link).is_ok()
        }
        #[cfg(windows)]
        {
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(ws.path().join("sub"))
                .output()
                .is_ok_and(|out| out.status.success())
        }
    };
    let root = fs::canonicalize(ws.path()).unwrap();

    assert_eq!(
        jail_external_or_rel_path(&root, &root, "sub/main.tex").map(|p| p.into_string()),
        Some("sub/main.tex".to_string())
    );
    assert_eq!(jail_external_or_rel_path(&root, &root, r"\\server\share\main.tex"), None);
    assert_eq!(jail_external_or_rel_path(&root, &root, "//server/share/main.tex"), None);
    if linked {
        let via_link = link.join("main.tex");
        assert_eq!(
            jail_external_or_rel_path(&root, &root, &via_link.to_string_lossy()),
            None
        );
    }
}

#[test]
fn resolver_reads_are_bounded() {
    use feedback_resolvers::util::{read_bounded, MAX_RESOLVER_FILE_BYTES};
    let dir = TempDir::new().unwrap();
    let small = dir.path().join("small.synctex");
    let large = dir.path().join("large.synctex");
    fs::write(&small, "SyncTeX Version:1\n").unwrap();
    let file = fs::File::create(&large).unwrap();
    file.set_len(MAX_RESOLVER_FILE_BYTES + 1).unwrap();
    assert_eq!(read_bounded(&small).unwrap(), b"SyncTeX Version:1\n");
    assert!(read_bounded(&large).is_none());
    assert!(read_bounded(dir.path()).is_none());
}
#[test]
fn normalize_text_expands_ligatures_joins_hyphenated_line_breaks_and_collapses_whitespace() {
    use feedback_resolvers::util::normalize_text;
    assert_eq!(
        normalize_text("ﬁrst   normali-\nzation\tcheck"),
        "first normalization check"
    );
    assert_eq!(normalize_text("Grö-\nße"), "Größe");
}
