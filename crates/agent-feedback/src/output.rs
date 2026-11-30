use std::io::{self, Write};
use std::path::Path;

use feedback_app::{DoctorReport, InitReport};
use feedback_domain::{
    AnchorDriftStatus, AnchorSelector, BulkResolveResponse, FeedbackDetail, FeedbackStatus,
    ListFeedbackResponse, MessageKind, ResolutionDisposition, SelectorKind, Severity,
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
        writeln!(handle, "Studio URL: {}", info.url)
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
        "Threads: {} total (open: {}, needs_clarification: {}, addressed: {}, resolved: {}) — showing {} of {}",
        resp.counts.total,
        resp.counts.open,
        resp.counts.needs_clarification,
        resp.counts.addressed,
        resp.counts.resolved,
        resp.items.len(),
        resp.total_matched
    );

    if resp.items.is_empty() {
        println!("(no matching feedback threads)");
        return Ok(());
    }

    for item in &resp.items {
        let status = status_label(item.status);
        let sev = item.severity.map(severity_label).unwrap_or("-");
        let quote_suffix = item
            .quote_excerpt
            .as_deref()
            .map(single_line_excerpt)
            .filter(|q| !q.is_empty())
            .map(|q| format!(" — {q}"))
            .unwrap_or_default();

        println!(
            "[{}] [{status:<19}] [{sev:<8}] {}{}",
            item.short_id, item.target_summary, quote_suffix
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
        "Status: {} | Severity: {} | ETag: {}",
        status_label(item.status),
        item.severity.map(severity_label).unwrap_or("none"),
        detail.etag
    );
    if !item.tags.is_empty() {
        let tags: Vec<&str> = item.tags.iter().map(String::as_str).collect();
        println!("Tags: {}", tags.join(", "));
    }
    println!(
        "Created: {} by {} | Updated: {}",
        item.created_at.to_rfc3339(),
        item.created_by.actor_label(),
        item.updated_at.to_rfc3339()
    );
    println!(
        "Anchor: {} ({})",
        item.anchor.target.summary_label(),
        selector_kind_label(item.anchor.selector.kind())
    );

    print_selector_details(&item.anchor.selector, embed_images);

    if !item.source_hints.is_empty() {
        println!("Source hints:");
        for hint in &item.source_hints {
            println!(
                "  - {}:{}-{} ({:?}, {})",
                hint.path, hint.lines.start_line, hint.lines.end_line, hint.confidence, hint.resolver
            );
        }
    }

    if let Some(res) = &detail.resolution {
        let note_part = res
            .note
            .as_deref()
            .map(|n| format!(" — {n}"))
            .unwrap_or_default();
        println!(
            "Drift: {} ({:?}){note_part}",
            drift_label(&res.status),
            res.confidence
        );
    }

    if let Some(addr) = &item.addressed {
        println!(
            "Addressed: {} by {} at {}",
            addr.summary,
            addr.addressed_by.actor_label(),
            addr.addressed_at.to_rfc3339()
        );
        if !addr.files_touched.is_empty() {
            let files: Vec<&str> = addr.files_touched.iter().map(|p| p.as_str()).collect();
            println!("  Files touched: {}", files.join(", "));
        }
        if let Some(commit) = &addr.commit_oid {
            println!("  Commit: {commit}");
        }
        if let Some(sha) = &addr.artifact_sha256 {
            println!("  Artifact SHA-256: {sha}");
        }
    }

    if let Some(res) = &item.resolved {
        let note_part = res
            .note
            .as_deref()
            .map(|n| format!(" — {n}"))
            .unwrap_or_default();
        println!(
            "Resolved: {} by {} at {}{note_part}",
            disposition_label(res.disposition),
            res.resolved_by.actor_label(),
            res.resolved_at.to_rfc3339()
        );
    }

    println!("Messages ({}):", item.messages.len());
    for (idx, msg) in item.messages.iter().enumerate() {
        let header = format!(
            "  {}. [{}] {}",
            idx + 1,
            msg.created_at.to_rfc3339(),
            msg.author.actor_label()
        );
        match &msg.kind {
            MessageKind::Comment { body } => {
                println!("{header} (comment): {body}");
            }
            MessageKind::ClarificationRequested { question } => {
                println!("{header} (clarification_requested): {question}");
            }
            MessageKind::Addressed { info } => {
                println!("{header} (addressed): {}", info.summary);
            }
            MessageKind::Resolved { info } => {
                let note = info
                    .note
                    .as_deref()
                    .map(|n| format!(" — {n}"))
                    .unwrap_or_default();
                println!(
                    "{header} (resolved: {}){note}",
                    disposition_label(info.disposition)
                );
            }
            MessageKind::Reopened { reason } => {
                let reason_text = reason
                    .as_deref()
                    .map(|r| format!(": {r}"))
                    .unwrap_or_default();
                println!("{header} (reopened){reason_text}");
            }
        }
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
            status_label(detail.item.status),
            detail.item.anchor.target.summary_label(),
            detail.etag
        );
    }
    Ok(())
}

pub fn print_bulk_resolve(
    resp: &BulkResolveResponse,
    json: bool,
    quiet: bool,
) -> Result<(), CliError> {
    if json {
        return print_json(resp);
    }
    if !quiet {
        if resp.resolved_ids.is_empty() {
            println!("Resolved 0 threads.");
        } else {
            let short_ids: Vec<String> = resp.resolved_ids.iter().map(|id| id.short_id()).collect();
            println!(
                "Resolved {} thread(s): {}",
                resp.resolved_count,
                short_ids.join(", ")
            );
        }
    }
    Ok(())
}

pub fn print_delete(id: &str, json: bool, quiet: bool) -> Result<(), CliError> {
    if json {
        return print_json(&DeleteOutput { deleted: true, id });
    }
    if !quiet {
        println!("Deleted thread {id}.");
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

pub fn print_init(report: &InitReport, json: bool, quiet: bool) -> Result<(), CliError> {
    if json {
        return print_json(report);
    }
    if !quiet {
        println!(
            "Initialized feedback store at {} (schema v{})",
            report.store_dir.display(),
            report.config.schema_version
        );
        if report.git_exclude_updated {
            println!("Added `.agent-feedback/` to `.git/info/exclude`.");
        }
    }
    Ok(())
}

pub fn print_doctor(report: &DoctorReport, json: bool) -> Result<(), CliError> {
    if json {
        return print_json(report);
    }

    println!("Workspace:     {}", report.workspace_root.display());
    println!(
        "Store ready:   {} (config: {}, .gitignore: {}, .gitattributes: {})",
        yes_no(report.store_initialized),
        yes_no(report.config_present),
        yes_no(report.gitignore_present),
        yes_no(report.gitattributes_present)
    );
    println!(
        "Threads:       {} active, {} tombstones, {} detached",
        report.active_threads, report.tombstones, report.detached_threads
    );
    if !report.corrupt_files.is_empty() {
        println!("Corrupt files: {}", report.corrupt_files.join(", "));
    }
    if !report.stale_tmp_files.is_empty() {
        println!("Stale temps:   {}", report.stale_tmp_files.join(", "));
    }
    if report.warnings.is_empty() {
        println!("Status:        healthy");
    } else {
        println!("Warnings:");
        for warning in &report.warnings {
            println!("  - {warning}");
        }
    }
    Ok(())
}

fn print_selector_details(selector: &AnchorSelector, embed_images: bool) {
    match selector {
        AnchorSelector::WholeArtifact => {}
        AnchorSelector::TextRange { lines, quote, .. } => {
            println!("Lines: {}-{}", lines.start_line, lines.end_line);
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
                println!("Hunk: {header}");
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
                println!("Heading: {}", heading_path.join(" > "));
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
                println!("Outline: {}", outline_path.join(" > "));
            }
            println!("Quote: {}", single_line_excerpt(&quote.exact));
        }
        AnchorSelector::SpatialRegion {
            page,
            snapshot,
            context_snapshot,
            nearby_text,
            ..
        } => {
            if let Some(p) = page {
                println!("PDF page: {p}");
            }
            if let Some(text) = nearby_text {
                println!("Nearby text: {text}");
            }
            if embed_images {
                if let Some(snap) = snapshot {
                    println!("Snapshot blob: .agent-feedback/blobs/{}.png", snap.sha256);
                }
                if let Some(ctx) = context_snapshot {
                    println!("Context blob:  .agent-feedback/blobs/{}.png", ctx.sha256);
                }
            }
        }
    }
}

fn single_line_excerpt(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let preview: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        format!("{preview}...")
    } else {
        preview
    }
}

const fn status_label(status: FeedbackStatus) -> &'static str {
    match status {
        FeedbackStatus::Open => "open",
        FeedbackStatus::NeedsClarification => "needs_clarification",
        FeedbackStatus::Addressed => "addressed",
        FeedbackStatus::Resolved => "resolved",
    }
}

const fn severity_label(severity: Severity) -> &'static str {
    match severity {
        Severity::Blocking => "blocking",
        Severity::Major => "major",
        Severity::Minor => "minor",
        Severity::Nit => "nit",
        Severity::Question => "question",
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
    }
}

const fn disposition_label(disposition: ResolutionDisposition) -> &'static str {
    match disposition {
        ResolutionDisposition::Fixed => "fixed",
        ResolutionDisposition::WontFix => "wont_fix",
        ResolutionDisposition::Obsolete => "obsolete",
        ResolutionDisposition::Duplicate => "duplicate",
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

const fn yes_no(b: bool) -> &'static str {
    if b {
        "yes"
    } else {
        "no"
    }
}
