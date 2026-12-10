//! `demo`: a small workspace with comments in every state, for trying the VS Code extension.

use std::fs;
use std::io::Cursor;
use std::path::Path;
use std::process::Command;

use anyhow::{bail, Context, Result};
use feedback_app::{FeedbackService, ServiceConfig};
use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, AuthorKind, BlobRef, CreateFeedbackRequest,
    DiffBasis, DiffChangeKind, DiffSide, Geometry2D, IncomingDecisionRequest, LineSpan,
    ListFeedbackQuery,
    MarkdownBlockKind, MediaType, NormRect, PdfPageHighlight, ReplyFeedbackRequest,
    ResolveFeedbackRequest, SafeRelativePath, StatusCounts, TextQuote, ThreadRef, ViewportInfo,
};
use feedback_store::{default_data_dir, StoreLayout};

use crate::build::workspace_root;

const CHECKLIST: &str = include_str!("demo_checklist.md");
const KEPT_NOTE: &str = "Which compiled artifacts? Name them here.";
const COPIED_FIXTURES: [&str; 7] = [
    "sample.py",
    "sample.ipynb",
    "sample.md",
    "sample.png",
    "sample.pdf",
    "sample.tex",
    "sample.synctex.gz",
];
/// US Letter in PDF points, the page size of `sample.pdf`.
const LETTER: ViewportInfo = ViewportInfo {
    width: 612.0,
    height: 792.0,
    rotation_deg: 0,
    view_box: None,
};

pub fn run(dir: Option<std::path::PathBuf>) -> Result<()> {
    let root = workspace_root()?;
    let folder = dir.unwrap_or_else(|| root.join("dist").join("demo-workspace"));
    let data_dir =
        default_data_dir().context("no per-user data directory; set AGENT_FEEDBACK_DATA_DIR")?;
    let counts = create(&root.join("fixtures/artifacts"), &folder, &data_dir)?;
    println!("Demo workspace: {}", folder.display());
    println!(
        "Sidebar: Incoming ({}), Open ({}), To review ({}), Resolved ({})",
        counts.incoming,
        counts.open,
        counts.awaiting_review,
        counts.resolved - counts.awaiting_review
    );
    println!("Checklist: {}", folder.join("CHECKLIST.md").display());
    Ok(())
}

/// Resets `folder` to the demo files and its store under `data_dir` to the demo comments.
pub fn create(fixtures: &Path, folder: &Path, data_dir: &Path) -> Result<StatusCounts> {
    reset_folder(folder)?;
    for name in COPIED_FIXTURES {
        fs::copy(fixtures.join(name), folder.join(name))
            .with_context(|| format!("copying fixture {name}"))?;
    }
    fs::write(
        folder.join("reviewed.pdf"),
        annotated_pdf(&fs::read(fixtures.join("sample.pdf"))?)?,
    )?;
    fs::write(folder.join("CHECKLIST.md"), CHECKLIST)?;

    git(folder, &["init", "-q"])?;
    git(folder, &["add", "."])?;
    git(folder, &["commit", "-q", "-m", "Demo files"])?;
    let py = fs::read_to_string(folder.join("sample.py"))?;
    fs::write(
        folder.join("sample.py"),
        py.replace(
            r#"print(f"batch={batch:02d} normalized={ratio:.4f}")"#,
            r#"print(f"batch {batch:>3}: {ratio:.1%} of peak")"#,
        ),
    )?;

    let canonical = fs::canonicalize(folder)?;
    let store = StoreLayout::for_workspace(data_dir, &canonical)
        .root()
        .to_path_buf();
    if store.exists() {
        fs::remove_dir_all(&store)
            .with_context(|| format!("removing the demo store {}", store.display()))?;
    }
    let svc = FeedbackService::open(ServiceConfig::new(folder).with_data_dir(data_dir))?;
    seed(&svc, &fs::read(folder.join("sample.png"))?)?;
    keep_annotation(&svc)?;
    Ok(svc
        .list_feedback(&ListFeedbackQuery {
            include_incoming: true,
            ..ListFeedbackQuery::default()
        })?
        .counts)
}

/// Empties `folder` without removing it, so a VS Code window showing it keeps working.
fn reset_folder(folder: &Path) -> Result<()> {
    if folder.exists() {
        for entry in fs::read_dir(folder)? {
            let path = entry?.path();
            if path.is_dir() {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            }
            .with_context(|| format!("removing {}", path.display()))?;
        }
    }
    fs::create_dir_all(folder)?;
    Ok(())
}

fn git(folder: &Path, args: &[&str]) -> Result<()> {
    let out = Command::new("git")
        .args([
            "-c",
            "user.name=Agent Feedback demo",
            "-c",
            "user.email=demo@example.invalid",
        ])
        .args(args)
        .current_dir(folder)
        .output()
        .context("running git")?;
    if !out.status.success() {
        bail!(
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    Ok(())
}

/// `sample.pdf` with comments by two other readers: a highlight, a note with a reply, and the
/// note the demo keeps ([`KEPT_NOTE`]).
fn annotated_pdf(sample_pdf: &[u8]) -> Result<Vec<u8>> {
    use lopdf::{dictionary, Document, Object};

    let mut doc = Document::load_mem(sample_pdf)?;
    let page_id = *doc
        .get_pages()
        .get(&1)
        .context("sample.pdf has no page 1")?;
    let highlight = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Highlight",
        "Rect" => vec![72.into(), 676.into(), 212.into(), 696.into()],
        // Without a colour, viewers paint the highlight black over the text.
        "C" => vec![1.0.into(), 0.9.into(), 0.3.into()],
        "QuadPoints" => vec![
            72.into(), 696.into(), 212.into(), 696.into(),
            72.into(), 676.into(), 212.into(), 676.into(),
        ],
        "Contents" => Object::string_literal("Could this section open with the main result?"),
        "T" => Object::string_literal("Ana"),
        "NM" => Object::string_literal("demo-highlight"),
    });
    let note = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "Rect" => vec![160.into(), 372.into(), 184.into(), 396.into()],
        "Contents" => Object::string_literal("Which batch sizes are these? Label the bars."),
        "T" => Object::string_literal("Ana"),
        "NM" => Object::string_literal("demo-note"),
    });
    let reply = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "Rect" => vec![160.into(), 372.into(), 184.into(), 396.into()],
        "Contents" => Object::string_literal("Agreed, and give the units."),
        "T" => Object::string_literal("Ben"),
        "NM" => Object::string_literal("demo-reply"),
        "IRT" => Object::Reference(note),
    });
    let kept = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "Rect" => vec![400.into(), 640.into(), 424.into(), 664.into()],
        "Contents" => Object::string_literal(KEPT_NOTE),
        "T" => Object::string_literal("Ben"),
        "NM" => Object::string_literal("demo-kept-note"),
    });
    doc.get_dictionary_mut(page_id)?.set(
        "Annots",
        vec![highlight.into(), note.into(), reply.into(), kept.into()],
    );
    let mut out = Vec::new();
    doc.save_to(&mut out)?;
    Ok(out)
}

fn seed(svc: &FeedbackService, png: &[u8]) -> Result<()> {
    let py = |lines| text_range("sample.py", lines);
    let md_block = |kind, ordinal, heading_path: &[&str], line| ArtifactAnchor {
        target: file("sample.md", MediaType::Markdown),
        selector: AnchorSelector::MarkdownBlock {
            heading_path: heading_path.iter().map(|s| s.to_string()).collect(),
            block_kind: kind,
            block_ordinal: ordinal,
            quote: empty_quote(),
            source_lines: Some(LineSpan::new(line, line)),
        },
    };
    let image = image::load_from_memory(png)?;
    let png_region = |x, y, w, h| -> Result<ArtifactAnchor> {
        Ok(ArtifactAnchor {
            target: file("sample.png", MediaType::RasterImage),
            selector: AnchorSelector::SpatialRegion {
                page: None,
                diff_side: None,
                geometry: Geometry2D::Rect {
                    x: f64::from(x) / f64::from(image.width()),
                    y: f64::from(y) / f64::from(image.height()),
                    w: f64::from(w) / f64::from(image.width()),
                    h: f64::from(h) / f64::from(image.height()),
                },
                viewport: ViewportInfo {
                    width: f64::from(image.width()),
                    height: f64::from(image.height()),
                    rotation_deg: 0,
                    view_box: None,
                },
                snapshot: Some(crop(svc, &image, x, y, w, h)?),
                context_snapshot: None,
                nearby_text: None,
                outline_path: Vec::new(),
            },
        })
    };

    // Open.
    comment(
        svc,
        py(LineSpan::new(21, 23)),
        "Returning zeros hides a bad measurement. Raise a ValueError when the peak is not positive.",
    )?;
    let units = comment(svc, py(LineSpan::new(13, 13)), "What unit is this?")?;
    reply(
        svc,
        &units,
        AuthorKind::Agent,
        "Milliseconds. Should I keep the field? Nothing reads it.",
    )?;
    reply(
        svc,
        &units,
        AuthorKind::User,
        "Keep it, and say in the docstring that it is in milliseconds.",
    )?;
    comment(
        svc,
        diff_range("sample.py", 42),
        "Is a percentage clearer here?",
    )?;
    comment(
        svc,
        md_block(
            MarkdownBlockKind::Paragraph,
            3,
            &["Architecture", "Overview"],
            7,
        ),
        "Out of date: comments are no longer stored in the project folder. Rewrite this sentence.",
    )?;
    comment(
        svc,
        whole("sample.md", MediaType::Markdown),
        "Add a one-sentence summary at the top for new readers.",
    )?;
    comment(svc, pdf_text(), "Call this section 'Motivation'.")?;
    comment(
        svc,
        pdf_region(),
        "Replace this placeholder with the chart from sample.png.",
    )?;
    comment(
        svc,
        png_region(288, 52, 64, 168)?,
        "This bar looks too tall. Check the value for batch size 64.",
    )?;

    // To review: resolved by the agent, waiting for the user.
    let rounding = comment(
        svc,
        py(LineSpan::new(25, 25)),
        "Round to 3 digits; the fourth is noise.",
    )?;
    resolve(
        svc,
        &rounding,
        AuthorKind::Agent,
        Some("Done: rounding now uses 3 digits."),
    )?;
    // The agent's edit: a docstring, not the rounding, so Show Change reveals that line 25
    // still says 4.
    let py_path = svc.workspace_root().join("sample.py");
    fs::write(
        &py_path,
        fs::read_to_string(&py_path)?.replace(
            "measurements matching the chart fixtures.",
            "measurements, rounded to 3 digits.",
        ),
    )?;
    let axis = comment(
        svc,
        png_region(36, 36, 36, 190)?,
        "The y-axis has no labels.",
    )?;
    resolve(
        svc,
        &axis,
        AuthorKind::Agent,
        Some("Added tick labels every 100 items/s."),
    )?;

    // Resolved: accepted by the user.
    let title = comment(
        svc,
        md_block(MarkdownBlockKind::Heading, 0, &["Architecture"], 1),
        "Should the title say 'Architecture overview'?",
    )?;
    resolve(
        svc,
        &title,
        AuthorKind::Agent,
        Some("Left it as is: the other documents use one-word titles."),
    )?;
    resolve(svc, &title, AuthorKind::User, None)?;
    let imports = comment(
        svc,
        py(LineSpan::new(3, 4)),
        "Check that both imports are used.",
    )?;
    resolve(svc, &imports, AuthorKind::User, None)?;
    Ok(())
}

/// Keeps the imported [`KEPT_NOTE`] and answers it, so it is open alongside the user's own
/// comments.
fn keep_annotation(svc: &FeedbackService) -> Result<()> {
    let incoming = svc.list_feedback(&ListFeedbackQuery {
        include_incoming: true,
        ..ListFeedbackQuery::default()
    })?;
    let id = incoming
        .items
        .iter()
        .find(|s| s.incoming && s.first_comment == KEPT_NOTE)
        .context("reviewed.pdf's kept note was not imported")?
        .id
        .to_string();
    svc.adopt_feedback(&IncomingDecisionRequest {
        threads: vec![ThreadRef {
            id: id.clone(),
            expected_etag: None,
        }],
    })?;
    reply(svc, &id, AuthorKind::User, "Yes, name them in sample.tex.")?;
    Ok(())
}

/// Uploads the `w`×`h` crop at `x`, `y` of `image`, as the image viewer does for a region.
fn crop(
    svc: &FeedbackService,
    image: &image::DynamicImage,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
) -> Result<BlobRef> {
    let mut png = Cursor::new(Vec::new());
    image
        .crop_imm(x, y, w, h)
        .write_to(&mut png, image::ImageFormat::Png)?;
    Ok(svc.upload_blob(png.get_ref())?)
}

fn comment(svc: &FeedbackService, anchor: ArtifactAnchor, body: &str) -> Result<String> {
    let detail = svc.create_feedback(CreateFeedbackRequest {
        anchor,
        body: body.to_string(),
        author: AuthorKind::User,
        source_hints: Vec::new(),
    })?;
    Ok(detail.item.id.to_string())
}

fn reply(svc: &FeedbackService, id: &str, author: AuthorKind, body: &str) -> Result<()> {
    svc.reply_feedback(
        id,
        ReplyFeedbackRequest {
            body: body.to_string(),
            author,
            expected_etag: None,
        },
    )?;
    Ok(())
}

fn resolve(svc: &FeedbackService, id: &str, author: AuthorKind, reply: Option<&str>) -> Result<()> {
    svc.resolve_feedback(
        id,
        ResolveFeedbackRequest {
            reply: reply.map(str::to_string),
            author,
            expected_etag: None,
        },
    )?;
    Ok(())
}

fn path(p: &str) -> SafeRelativePath {
    SafeRelativePath::new(p).expect("demo paths are valid")
}

fn file(p: &str, media_type: MediaType) -> ArtifactTarget {
    ArtifactTarget::WorkspaceFile {
        path: path(p),
        media_type,
        sha256: None,
        git_head_oid: None,
    }
}

fn empty_quote() -> TextQuote {
    TextQuote {
        exact: String::new(),
        prefix: String::new(),
        suffix: String::new(),
    }
}

fn whole(p: &str, media_type: MediaType) -> ArtifactAnchor {
    ArtifactAnchor {
        target: file(p, media_type),
        selector: AnchorSelector::WholeArtifact,
    }
}

fn text_range(p: &str, lines: LineSpan) -> ArtifactAnchor {
    ArtifactAnchor {
        target: file(p, MediaType::Text),
        selector: AnchorSelector::TextRange {
            lines,
            quote: empty_quote(),
            heading_or_symbol_path: Vec::new(),
        },
    }
}

/// A comment on the uncommitted side of a line changed since the last commit.
fn diff_range(p: &str, line: u32) -> ArtifactAnchor {
    ArtifactAnchor {
        target: ArtifactTarget::GitDiffEntry {
            new_path: path(p),
            old_path: None,
            change_kind: DiffChangeKind::Modified,
            basis: DiffBasis::WorkingTreeVsIndex,
            media_type: MediaType::Text,
            old_blob_oid: None,
            new_blob_oid: None,
            new_sha256: None,
        },
        selector: AnchorSelector::DiffRange {
            side: DiffSide::New,
            old_lines: None,
            new_lines: Some(LineSpan::new(line, line)),
            hunk_header: None,
            quote: TextQuote {
                exact: r#"        print(f"batch {batch:>3}: {ratio:.1%} of peak")"#.to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
        },
    }
}

/// `rect` in PDF points, origin bottom left, as a top-left normalised rectangle.
fn letter_rect(rect: [f64; 4]) -> NormRect {
    let [x0, y0, x1, y1] = rect;
    NormRect {
        x: x0 / LETTER.width,
        y: (LETTER.height - y1) / LETTER.height,
        w: (x1 - x0) / LETTER.width,
        h: (y1 - y0) / LETTER.height,
    }
}

fn pdf_text() -> ArtifactAnchor {
    ArtifactAnchor {
        target: file("sample.pdf", MediaType::Pdf),
        selector: AnchorSelector::PdfText {
            segments: vec![PdfPageHighlight {
                page: 1,
                viewport: LETTER,
                rects: vec![letter_rect([72.0, 676.0, 212.0, 696.0])],
            }],
            quote: TextQuote {
                exact: "1 Introduction".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            outline_path: Vec::new(),
        },
    }
}

fn pdf_region() -> ArtifactAnchor {
    let r = letter_rect([160.0, 372.0, 360.0, 432.0]);
    ArtifactAnchor {
        target: file("sample.pdf", MediaType::Pdf),
        selector: AnchorSelector::SpatialRegion {
            page: Some(1),
            diff_side: None,
            geometry: Geometry2D::Rect {
                x: r.x,
                y: r.y,
                w: r.w,
                h: r.h,
            },
            viewport: LETTER,
            snapshot: None,
            context_snapshot: None,
            // The viewer finds no text within reach of the chart.
            nearby_text: None,
            outline_path: Vec::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_has_the_section_counts_the_checklist_states() {
        let root = workspace_root().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let data_dir = tempfile::tempdir().unwrap();
        let build = || {
            create(
                &root.join("fixtures/artifacts"),
                folder.path(),
                data_dir.path(),
            )
            .unwrap()
        };
        build();
        let counts = build();
        assert_eq!(
            (
                counts.incoming,
                counts.open,
                counts.awaiting_review,
                counts.resolved
            ),
            (2, 9, 2, 4)
        );
    }
}
