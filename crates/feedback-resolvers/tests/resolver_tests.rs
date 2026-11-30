use std::fs;
use std::path::Path;

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, Geometry2D, LineSpan, MarkdownBlockKind,
    MediaType, NormRect, PdfPageHighlight, SafeRelativePath, Sha256Hex, SourceConfidence,
    TextQuote, ViewportInfo,
};
use feedback_resolvers::{
    bp_to_sp, sample_points_for_geometry, sp_to_bp, unrotate_norm_point, unrotate_norm_rect,
    HeuristicTextResolver, MarkdownDomResolver, MarkdownQuartoResolver, PdfPointBp,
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
fn synctex_resolver_maps_sample_pdf_text_and_figure_to_sample_tex() {
    let resolver = SyncTeXResolver::pure_rust_only();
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
    let hints = resolver.resolve(&workspace, &heading_anchor).unwrap();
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
    let fig_hints = resolver.resolve(&workspace, &figure_anchor).unwrap();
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
    let cap_hints = resolver.resolve(&workspace, &caption_anchor).unwrap();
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
    let rot_hints = resolver.resolve(&workspace, &rotated_anchor).unwrap();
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
    let hints = resolver.resolve(dir.path(), &quote_anchor).unwrap();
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
    let fig_hints = resolver.resolve(dir.path(), &fig_anchor).unwrap();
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
    let inc_hints = resolver.resolve(multi_dir.path(), &inc_anchor).unwrap();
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
    let dom_hints = dom.resolve(&fx, &md_dom_anchor).unwrap();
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
    let md_hints = quarto.resolve(&fx, &md_no_lines_anchor).unwrap();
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
    let qmd_hints = quarto.resolve(qmd_dir.path(), &pdf_to_qmd_anchor).unwrap();
    assert_eq!(qmd_hints.len(), 1);
    assert_eq!(qmd_hints[0].path.as_str(), "report.qmd");
    assert_eq!(qmd_hints[0].lines, LineSpan::new(8, 8));
    assert_eq!(qmd_hints[0].confidence, SourceConfidence::High);
}

#[test]
fn heuristic_resolver_and_pipeline_cache_handle_external_and_non_stem_sources() {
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
    assert_eq!(pipeline.cached_artifact_count(), 1);

    // Repeat call hits cache cleanly.
    let cached_hints = pipeline.resolve_hints(dir.path(), &anchor);
    assert_eq!(cached_hints, hints);
    assert_eq!(pipeline.cached_artifact_count(), 1);

    // 2) External PDF with unrelated text returns `[]` cleanly.
    let heuristic = HeuristicTextResolver::new();
    let external_anchor = ArtifactAnchor {
        target: ArtifactTarget::ExternalArtifact {
            display_name: "external-paper.pdf".to_string(),
            original_path_hint: None,
            media_type: MediaType::Pdf,
            sha256: Sha256Hex::hash_bytes(b"external-pdf"),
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
    assert!(heuristic.resolve(dir.path(), &external_anchor).unwrap().is_empty());
    assert!(pipeline.resolve_hints(dir.path(), &external_anchor).is_empty());
}
