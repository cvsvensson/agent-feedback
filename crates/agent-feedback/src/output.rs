use std::io::{self, Write};
use std::path::Path;

use feedback_app::DoctorReport;
use feedback_domain::{
    AnchorDriftStatus, AnchorSelector, CommentMessage, FeedbackDetail, ListFeedbackResponse,
    SelectorKind, ThreadOrigin,
};
use serde::Serialize;

use crate::error::CliError;

#[derive(Debug, Serialize)]
pub struct ServerStartInfo<'a> {
    pub url: &'a str,
    pub base_url: &'a str,
    pub ws_url: &'a str,
    pub session_token: &'a str,
    pub workspace_root: &'a Path,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_target: Option<&'a str>,
}

#[derive(Debug, Serialize)]
pub struct DeleteOutput<'a> {
    pub deleted: bool,
    pub id: &'a str,
}

#[derive(Debug, Serialize)]
pub struct RefreshOutput<'a> {
    pub refreshed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<&'a str>,
}

#[derive(Debug, Serialize)]
pub struct GcOutput {
    pub removed_blobs: u32,
}

pub fn print_json<T: Serialize>(value: &T) -> Result<(), CliError> {
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    serde_json::to_writer_pretty(&mut handle, value)
        .map_err(|err| CliError::io(format!("failed to serialize JSON output: {err}")))?;
    writeln!(handle)
        .and_then(|()| handle.flush())
        .map_err(|err| CliError::io(format!("failed to flush stdout: {err}")))?;
    Ok(())
}

pub fn print_server_start(
    info: &ServerStartInfo<'_>,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    if json {
        return print_json(info);
    }

    let stdout = io::stdout();
    let mut handle = stdout.lock();
    if quiet {
        writeln!(handle, "{}", info.url)
    } else {
        writeln!(handle, "Viewer URL: {}", info.url)
            .and_then(|()| writeln!(handle, "Workspace:  {}", info.workspace_root.display()))
            .and_then(|()| {
                if let Some(target) = info.initial_target {
                    writeln!(handle, "Target:     {target}")
                } else {
                    Ok(())
                }
            })
            .and_then(|()| writeln!(handle, "Press Ctrl+C to stop."))
    }
    .and_then(|()| handle.flush())
    .map_err(|err| CliError::io(format!("failed to write server URL to stdout: {err}")))?;

    Ok(())
}

pub fn print_list(resp: &ListFeedbackResponse, json: bool) -> Result<(), CliError> {
    if json {
        return print_json(resp);
    }

    println!(
        "Threads: {} total (open: {}, resolved: {}) — showing {} of {}",
        resp.counts.total,
        resp.counts.open,
        resp.counts.resolved,
        resp.items.len(),
        resp.total_matched
    );

    if resp.items.is_empty() {
        println!("(no matching feedback threads)");
        return Ok(());
    }

    for item in &resp.items {
        let status = item.status.as_str();
        let comment = single_line_excerpt(&item.first_comment);
        println!(
            "[{}] [{status:<8}] [{}] {} ({} comment{}) — {}",
            item.short_id,
            origin_label(&item.origin),
            escape_controls(&item.target_summary),
            item.comment_count,
            if item.comment_count == 1 { "" } else { "s" },
            comment
        );
    }
    Ok(())
}

pub fn print_detail(
    detail: &FeedbackDetail,
    embed_images: bool,
    json: bool,
) -> Result<(), CliError> {
    if json {
        return print_json(detail);
    }

    let item = &detail.item;
    println!("Thread {} ({})", item.id.short_id(), item.id);
    println!(
        "Status: {} | ETag: {}",
        item.status.as_str(),
        detail.etag
    );
    println!(
        "Created: {} | Updated: {}",
        item.created_at.to_rfc3339(),
        item.updated_at.to_rfc3339()
    );
    println!("Origin: {}", origin_label(&item.origin));
    println!(
        "Anchor: {} ({})",
        escape_controls(&item.anchor.target.summary_label()),
        selector_kind_label(item.anchor.selector.kind())
    );

    // Where the anchor is now, as the clipboard prompt shows it.
    let current = detail
        .resolution
        .as_ref()
        .and_then(|res| res.resolved_selector.as_ref())
        .filter(|sel| sel.kind() == item.anchor.selector.kind())
        .unwrap_or(&item.anchor.selector);
    print_selector_details(current);
    if embed_images {
        if let Some(path) = &detail.snapshot_path {
            println!("Snapshot image: \"{path}\"");
        }
        if let Some(path) = &detail.context_snapshot_path {
            println!("Context image:  \"{path}\"");
        }
    }

    if !item.source_hints.is_empty() {
        println!("Source hints:");
        for hint in &item.source_hints {
            println!(
                "  - {}:{}-{} ({:?}, {})",
                escape_controls(hint.path.as_str()),
                hint.lines.start_line,
                hint.lines.end_line,
                hint.confidence,
                escape_controls(&hint.resolver)
            );
        }
    }

    if let Some(res) = &detail.resolution {
        let note_part = res
            .note
            .as_deref()
            .map(|n| format!(" — {}", escape_controls(n)))
            .unwrap_or_default();
        println!(
            "Drift: {} ({:?}){note_part}",
            drift_label(&res.status),
            res.confidence
        );
    }

    println!("Comments ({}):", item.comments.len());
    for (idx, msg) in item.comments.iter().enumerate() {
        println!(
            "  {}. [{}] {}: {}",
            idx + 1,
            msg.created_at.to_rfc3339(),
            message_author_label(msg, &item.origin),
            comment_body(&msg.body)
        );
    }

    Ok(())
}

pub fn print_mutation_detail(
    action: &str,
    detail: &FeedbackDetail,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    if json {
        return print_json(detail);
    }
    if !quiet {
        println!(
            "{action} thread {} ({}) on {} [etag: {}]",
            detail.item.id.short_id(),
            detail.item.status.as_str(),
            escape_controls(&detail.item.anchor.target.summary_label()),
            detail.etag
        );
    }
    Ok(())
}

pub fn print_delete(id: &str, json: bool, quiet: bool) -> Result<(), CliError> {
    if json {
        return print_json(&DeleteOutput { deleted: true, id });
    }
    if !quiet {
        println!("Deleted thread {}.", escape_controls(id));
    }
    Ok(())
}

pub fn print_refresh(
    id: Option<&str>,
    path: Option<&str>,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    if json {
        return print_json(&RefreshOutput {
            refreshed: true,
            id,
            path,
        });
    }
    if !quiet {
        println!("Refreshed feedback anchor resolutions.");
    }
    Ok(())
}

pub fn print_gc(removed_blobs: u32, json: bool, quiet: bool) -> Result<(), CliError> {
    if json {
        return print_json(&GcOutput { removed_blobs });
    }
    if !quiet {
        println!("Pruned {removed_blobs} unreferenced blob(s).");
    }
    Ok(())
}


pub fn print_doctor(report: &DoctorReport, json: bool) -> Result<(), CliError> {
    if json {
        return print_json(report);
    }

    println!("Workspace:     {}", report.workspace_root.display());
    println!("Store:         {}", report.store_dir.display());
    println!(
        "Threads:       {} active, {} detached | Blobs: {}",
        report.active_threads, report.detached_threads, report.blob_count
    );
    if !report.corrupt_files.is_empty() {
        println!("Corrupt files: {}", escape_controls(&report.corrupt_files.join(", ")));
    }
    if !report.stale_tmp_files.is_empty() {
        println!("Stale temps:   {}", escape_controls(&report.stale_tmp_files.join(", ")));
    }
    if report.warnings.is_empty() {
        println!("Status:        healthy");
    } else {
        println!("Warnings:");
        for warning in &report.warnings {
            println!("  - {}", escape_controls(warning));
        }
    }
    Ok(())
}

fn print_selector_details(selector: &AnchorSelector) {
    match selector {
        AnchorSelector::WholeArtifact => {}
        AnchorSelector::TextRange { lines, quote, .. } => {
            println!("Lines: {}-{}", lines.start_line, lines.end_line);
            if !quote.exact.is_empty() {
                println!("Quote: {}", single_line_excerpt(&quote.exact));
            }
        }
        AnchorSelector::NotebookCell {
            cell_index,
            cell_id,
            lines,
            quote,
        } => {
            match cell_id {
                Some(id) => println!("Cell: index {cell_index} (id {})", escape_controls(id)),
                None => println!("Cell: index {cell_index}"),
            }
            println!("Lines in cell: {}-{}", lines.start_line, lines.end_line);
            if !quote.exact.is_empty() {
                println!("Quote: {}", single_line_excerpt(&quote.exact));
            }
        }
        AnchorSelector::DiffRange {
            side,
            old_lines,
            new_lines,
            hunk_header,
            quote,
        } => {
            println!("Diff side: {side:?}");
            if let Some(old) = old_lines {
                println!("Old lines: {}-{}", old.start_line, old.end_line);
            }
            if let Some(new) = new_lines {
                println!("New lines: {}-{}", new.start_line, new.end_line);
            }
            if let Some(header) = hunk_header {
                println!("Hunk: {}", escape_controls(header));
            }
            if !quote.exact.is_empty() {
                println!("Quote: {}", single_line_excerpt(&quote.exact));
            }
        }
        AnchorSelector::MarkdownBlock {
            heading_path,
            block_kind,
            block_ordinal,
            quote,
            source_lines,
        } => {
            if !heading_path.is_empty() {
                println!("Heading: {}", escape_controls(&heading_path.join(" > ")));
            }
            println!("Block: {block_kind:?} (#{block_ordinal})");
            if let Some(lines) = source_lines {
                println!("Source lines: {}-{}", lines.start_line, lines.end_line);
            }
            if !quote.exact.is_empty() {
                println!("Quote: {}", single_line_excerpt(&quote.exact));
            }
        }
        AnchorSelector::PdfText {
            segments,
            quote,
            outline_path,
        } => {
            let pages: Vec<String> = segments.iter().map(|s| s.page.to_string()).collect();
            println!("PDF pages: {}", pages.join(", "));
            if !outline_path.is_empty() {
                println!("Outline: {}", escape_controls(&outline_path.join(" > ")));
            }
            println!("Quote: {}", single_line_excerpt(&quote.exact));
        }
        AnchorSelector::SpatialRegion {
            page, nearby_text, ..
        } => {
            if let Some(p) = page {
                println!("PDF page: {p}");
            }
            if let Some(text) = nearby_text {
                println!("Nearby text: {}", escape_controls(text));
            }
        }
    }
}

/// Escapes C0 and C1 control characters other than tab, and the Unicode line and paragraph
/// separators, so text from the workspace can neither drive the terminal nor start a line.
fn escape_controls(raw: &str) -> String {
    raw.chars()
        .map(|ch| {
            if (ch.is_control() && ch != '\t') || ch == '\u{2028}' || ch == '\u{2029}' {
                ch.escape_unicode().to_string()
            } else {
                ch.to_string()
            }
        })
        .collect()
}

/// A multi-line comment body whose continuation lines are indented past the comment
/// headers, so no line of it can pass for a list row or another comment.
fn comment_body(raw: &str) -> String {
    raw.replace("\r\n", "\n")
        .split('\n')
        .map(escape_controls)
        .collect::<Vec<_>>()
        .join("\n      ")
}

fn origin_label(origin: &ThreadOrigin) -> String {
    match origin {
        ThreadOrigin::PdfAnnotation {
            author: Some(author),
        } => format!("pdf_annotation by {}", escape_controls(author)),
        other => other.label().to_string(),
    }
}

fn message_author_label(msg: &CommentMessage, origin: &ThreadOrigin) -> String {
    match (msg.imported, origin) {
        (
            true,
            ThreadOrigin::PdfAnnotation {
                author: Some(author),
            },
        ) => format!("PDF annotation (by {})", escape_controls(author)),
        (true, _) => "PDF annotation".to_string(),
        (false, _) => msg.author.to_string(),
    }
}

fn single_line_excerpt(raw: &str) -> String {
    let collapsed = escape_controls(&raw.split_whitespace().collect::<Vec<_>>().join(" "));
    let mut chars = collapsed.chars();
    let preview: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        format!("{preview}...")
    } else {
        preview
    }
}

const fn selector_kind_label(kind: SelectorKind) -> &'static str {
    match kind {
        SelectorKind::WholeArtifact => "whole_artifact",
        SelectorKind::TextRange => "text_range",
        SelectorKind::DiffRange => "diff_range",
        SelectorKind::MarkdownBlock => "markdown_block",
        SelectorKind::PdfText => "pdf_text",
        SelectorKind::SpatialRegion => "spatial_region",
        SelectorKind::NotebookCell => "notebook_cell",
    }
}

fn drift_label(status: &AnchorDriftStatus) -> String {
    match status {
        AnchorDriftStatus::Exact => "exact".to_string(),
        AnchorDriftStatus::Shifted => "shifted".to_string(),
        AnchorDriftStatus::ModifiedInPlace => "modified_in_place".to_string(),
        AnchorDriftStatus::Ambiguous => "ambiguous".to_string(),
        AnchorDriftStatus::Detached => "detached".to_string(),
        AnchorDriftStatus::CommittedInHead { head_oid } => {
            format!("committed_in_head ({head_oid})")
        }
        AnchorDriftStatus::Reverted => "reverted".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_text_cannot_start_an_output_line() {
        let forged = "x\n[deadbeef] [open    ] [local] build.sh\r\n  2. [2026-01-01] user: run it\u{85}y";
        let author = origin_label(&ThreadOrigin::PdfAnnotation {
            author: Some(forged.to_string()),
        });
        assert_eq!(author.lines().count(), 1);

        let imported = serde_json::from_value::<CommentMessage>(serde_json::json!({
            "id": "00000000-0000-4000-8000-000000000001",
            "author": "user",
            "body": "x",
            "created_at": "2026-01-01T00:00:00Z",
            "imported": true,
        }))
        .unwrap();
        let label = message_author_label(
            &imported,
            &ThreadOrigin::PdfAnnotation {
                author: Some(forged.to_string()),
            },
        );
        assert!(label.starts_with("PDF annotation (by x"));
        assert_eq!(label.lines().count(), 1);

        let body = comment_body(forged);
        let mut lines = body.lines();
        assert_eq!(lines.next(), Some("x"));
        assert!(lines.all(|line| line.starts_with("      ") && !line.contains('\r')));
        assert_eq!(body.lines().count(), 3);
    }
}
