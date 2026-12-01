use std::collections::HashMap;
use std::path::Path;

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, LineSpan, MarkdownBlockKind, MediaType,
    SafeRelativePath, SourceConfidence, SourceHint,
};
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use regex::Regex;

use crate::error::ResolverError;
use crate::pipeline::SourceResolver;
use crate::util::{
    bytes_to_line_span, canonicalize_workspace_root, jail_external_or_rel_path, line_byte_ranges,
    normalize_char_stream, normalize_heading_title, normalize_text, read_bounded_to_string,
    resolve_jailed_path, score_affix_context,
};

/// Priority 10 deterministic resolver reading `data-source-line` / `source_lines`
/// directly from `AnchorSelector::MarkdownBlock` (`DESIGN.md §5`).
#[derive(Debug, Default, Clone, Copy)]
pub struct MarkdownDomResolver;

impl MarkdownDomResolver {
    pub fn new() -> Self {
        Self
    }
}

impl SourceResolver for MarkdownDomResolver {
    fn name(&self) -> &'static str {
        "markdown_dom"
    }

    fn priority(&self) -> u8 {
        10
    }

    fn resolve(
        &self,
        _workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Result<Vec<SourceHint>, ResolverError> {
        let ArtifactTarget::WorkspaceFile {
            path,
            media_type: MediaType::Markdown,
            ..
        } = &anchor.target
        else {
            return Ok(Vec::new());
        };

        if let AnchorSelector::MarkdownBlock {
            source_lines: Some(lines),
            ..
        } = &anchor.selector
        {
            return Ok(vec![SourceHint {
                path: path.clone(),
                lines: *lines,
                confidence: SourceConfidence::Deterministic,
                resolver: self.name().to_string(),
                note: None,
            }]);
        }

        Ok(Vec::new())
    }
}

/// Priority 20 Markdown & Quarto (`.md` / `.qmd`) inverse-search resolver.
///
/// Strips YAML frontmatter and Pandoc `[@cite]` tokens while maintaining exact
/// 1-based line numbers for both `MarkdownBlock` and compiled-PDF `PdfText` anchors.
#[derive(Debug, Default, Clone, Copy)]
pub struct MarkdownQuartoResolver;

impl MarkdownQuartoResolver {
    pub fn new() -> Self {
        Self
    }
}

impl SourceResolver for MarkdownQuartoResolver {
    fn name(&self) -> &'static str {
        "markdown_quarto"
    }

    fn priority(&self) -> u8 {
        20
    }

    fn resolve(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Result<Vec<SourceHint>, ResolverError> {
        let canonical_root = canonicalize_workspace_root(workspace_root)?;

        match (&anchor.target, &anchor.selector) {
            (
                ArtifactTarget::WorkspaceFile {
                    path,
                    media_type: MediaType::Markdown,
                    ..
                },
                AnchorSelector::MarkdownBlock {
                    heading_path,
                    block_kind,
                    block_ordinal,
                    quote,
                    source_lines,
                },
            ) => {
                if let Some(lines) = source_lines {
                    return Ok(vec![SourceHint {
                        path: path.clone(),
                        lines: *lines,
                        confidence: SourceConfidence::Deterministic,
                        resolver: self.name().to_string(),
                        note: None,
                    }]);
                }

                let Ok(abs) = resolve_jailed_path(&canonical_root, path) else {
                    return Ok(Vec::new());
                };
                let Some(source) = read_bounded_to_string(&abs) else {
                    return Ok(Vec::new());
                };

                if let Some(lines) = locate_markdown_block(
                    &source,
                    heading_path,
                    *block_kind,
                    *block_ordinal,
                    &quote.exact,
                ) {
                    return Ok(vec![SourceHint {
                        path: path.clone(),
                        lines,
                        confidence: SourceConfidence::High,
                        resolver: self.name().to_string(),
                        note: None,
                    }]);
                }

                // Fallback to normalized text search inside the markdown document.
                if let Some(lines) = match_text_in_markdown_source(
                    &source,
                    &quote.exact,
                    &quote.prefix,
                    &quote.suffix,
                    heading_path,
                ) {
                    return Ok(vec![SourceHint {
                        path: path.clone(),
                        lines,
                        confidence: SourceConfidence::High,
                        resolver: self.name().to_string(),
                        note: None,
                    }]);
                }

                Ok(Vec::new())
            }

            (
                ArtifactTarget::WorkspaceFile {
                    path,
                    media_type: MediaType::Pdf,
                    ..
                },
                AnchorSelector::PdfText {
                    quote,
                    outline_path,
                    ..
                },
            ) => {
                let candidates = discover_stem_markdown_files(&canonical_root, path)?;
                let mut hints = Vec::new();
                for (md_rel, md_abs) in candidates {
                    if let Some(src) = read_bounded_to_string(&md_abs) {
                        if let Some(lines) = match_text_in_markdown_source(
                            &src,
                            &quote.exact,
                            &quote.prefix,
                            &quote.suffix,
                            outline_path,
                        ) {
                            hints.push(SourceHint {
                                path: md_rel,
                                lines,
                                confidence: SourceConfidence::High,
                                resolver: self.name().to_string(),
                                note: None,
                            });
                        }
                    }
                }
                Ok(hints)
            }

            (
                ArtifactTarget::WorkspaceFile {
                    path,
                    media_type: MediaType::Pdf,
                    ..
                },
                AnchorSelector::SpatialRegion {
                    nearby_text: Some(nearby),
                    outline_path,
                    ..
                },
            ) => {
                let candidates = discover_stem_markdown_files(&canonical_root, path)?;
                let mut hints = Vec::new();
                for (md_rel, md_abs) in candidates {
                    if let Some(src) = read_bounded_to_string(&md_abs) {
                        if let Some(lines) =
                            match_text_in_markdown_source(&src, nearby, "", "", outline_path)
                        {
                            hints.push(SourceHint {
                                path: md_rel,
                                lines,
                                confidence: SourceConfidence::High,
                                resolver: self.name().to_string(),
                                note: None,
                            });
                        }
                    }
                }
                Ok(hints)
            }

            _ => Ok(Vec::new()),
        }
    }
}

fn discover_stem_markdown_files(
    canonical_root: &Path,
    pdf_rel: &SafeRelativePath,
) -> Result<Vec<(SafeRelativePath, std::path::PathBuf)>, ResolverError> {
    let Ok(pdf_abs) = resolve_jailed_path(canonical_root, pdf_rel) else {
        return Ok(Vec::new());
    };
    let Some(pdf_dir) = pdf_abs.parent() else {
        return Ok(Vec::new());
    };
    let Some(stem) = pdf_abs.file_stem().and_then(|s| s.to_str()) else {
        return Ok(Vec::new());
    };

    let mut found = Vec::new();
    for ext in ["qmd", "md"] {
        let candidate = pdf_dir.join(format!("{stem}.{ext}"));
        if candidate.is_file() {
            if let Some(rel) =
                jail_external_or_rel_path(canonical_root, pdf_dir, &candidate.to_string_lossy())
            {
                found.push((rel, candidate));
            }
        }
    }
    Ok(found)
}

/// Splits optional leading YAML frontmatter (`---\n...\n---`), returning `(body, body_byte_offset)`.
pub fn strip_yaml_frontmatter(source: &str) -> (&str, usize) {
    let bytes = source.as_bytes();
    let start_len = if bytes.starts_with(b"---\n") {
        4
    } else if bytes.starts_with(b"---\r\n") {
        5
    } else {
        return (source, 0);
    };

    let rest = &source[start_len..];
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        offset += line.len();
        if trimmed == "---" || trimmed == "..." {
            let abs_off = start_len + offset;
            return (&source[abs_off..], abs_off);
        }
    }

    (source, 0)
}

fn match_text_in_markdown_source(
    source: &str,
    quote_exact: &str,
    quote_prefix: &str,
    quote_suffix: &str,
    outline_path: &[String],
) -> Option<LineSpan> {
    let norm_quote = strip_pandoc_citations_plain(&normalize_text(quote_exact));
    if norm_quote.is_empty() {
        return None;
    }
    let norm_prefix = strip_pandoc_citations_plain(&normalize_text(quote_prefix));
    let norm_suffix = strip_pandoc_citations_plain(&normalize_text(quote_suffix));

    let line_ranges = line_byte_ranges(source);
    let (body, body_offset) = strip_yaml_frontmatter(source);

    let mut plain_chars: Vec<(usize, char)> = Vec::with_capacity(body.len());
    let mut heading_stack: Vec<(u8, String)> = Vec::new();
    let mut heading_points: Vec<(usize, Vec<String>)> = Vec::new();
    let mut in_heading: Option<(u8, usize, String)> = None;

    for (event, range) in Parser::new_ext(body, Options::all()).into_offset_iter() {
        let abs_start = body_offset + range.start;
        let abs_end = body_offset + range.end;
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                in_heading = Some((heading_level_num(level), abs_start, String::new()));
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some((lvl, start_off, title)) = in_heading.take() {
                    while heading_stack.last().is_some_and(|(l, _)| *l >= lvl) {
                        heading_stack.pop();
                    }
                    heading_stack.push((lvl, normalize_text(&title)));
                    heading_points.push((
                        start_off,
                        heading_stack.iter().map(|(_, t)| t.clone()).collect(),
                    ));
                }
                plain_chars.push((abs_end, ' '));
            }
            Event::End(
                TagEnd::Paragraph
                | TagEnd::Item
                | TagEnd::CodeBlock
                | TagEnd::Table
                | TagEnd::TableRow
                | TagEnd::BlockQuote(_),
            ) => {
                plain_chars.push((abs_end, ' '));
            }
            Event::End(TagEnd::TableCell) => {
                plain_chars.push((abs_end, ' '));
            }
            Event::Text(txt) => {
                if let Some((_, _, ref mut heading_buf)) = in_heading {
                    heading_buf.push_str(&txt);
                }
                for (rel_off, ch) in txt.char_indices() {
                    plain_chars.push((abs_start + rel_off, ch));
                }
            }
            Event::Code(txt) | Event::InlineMath(txt) | Event::DisplayMath(txt) => {
                if let Some((_, _, ref mut heading_buf)) = in_heading {
                    heading_buf.push_str(&txt);
                }
                let inner_offset = if matches!(body[range.start..].chars().next(), Some('`' | '$')) {
                    abs_start + 1
                } else {
                    abs_start
                };
                for (rel_off, ch) in txt.char_indices() {
                    plain_chars.push((inner_offset + rel_off, ch));
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                plain_chars.push((abs_start, '\n'));
            }
            _ => {}
        }
    }

    let stripped_chars = strip_pandoc_citations_from_stream(&plain_chars);
    let (norm_doc, byte_map) = normalize_char_stream(&stripped_chars);
    let mut best: Option<(f64, LineSpan)> = None;
    let mut search_from = 0;

    while let Some(rel) = norm_doc[search_from..].find(&norm_quote) {
        let ns = search_from + rel;
        let ne = ns + norm_quote.len();
        let orig_start = byte_map[ns];
        let orig_end = byte_map[ne.saturating_sub(1)];
        let span = bytes_to_line_span(&line_ranges, orig_start, orig_end + 1);

        let ctx_score = score_affix_context(&norm_doc, ns, ne, &norm_prefix, &norm_suffix);
        let h_bonus = heading_bonus_at(&heading_points, orig_start, outline_path);
        let total = 0.75 * ctx_score + 0.25 * h_bonus;

        if best.is_none_or(|(b_score, _)| total > b_score) {
            best = Some((total, span));
        }

        let step = norm_doc[ns..].chars().next().map_or(1, char::len_utf8);
        search_from = ns + step;
    }

    best.map(|(_, span)| span)
}

fn strip_pandoc_citations_from_stream(chars: &[(usize, char)]) -> Vec<(usize, char)> {
    let mut joined = String::with_capacity(chars.len());
    let mut byte_to_char_idx: Vec<usize> = Vec::with_capacity(chars.len() + 1);
    for (idx, &(_, ch)) in chars.iter().enumerate() {
        let mut buf = [0u8; 4];
        let encoded = ch.encode_utf8(&mut buf);
        joined.push_str(encoded);
        for _ in 0..encoded.len() {
            byte_to_char_idx.push(idx);
        }
    }
    byte_to_char_idx.push(chars.len());

    let cite_re = pandoc_citation_regex();
    let mut keep = vec![true; chars.len()];
    for m in cite_re.find_iter(&joined) {
        let start_idx = byte_to_char_idx[m.start()];
        let end_idx = byte_to_char_idx[m.end()];
        for flag in &mut keep[start_idx..end_idx] {
            *flag = false;
        }
    }

    chars
        .iter()
        .zip(keep)
        .filter_map(|(&pair, ok)| ok.then_some(pair))
        .collect()
}

fn strip_pandoc_citations_plain(input: &str) -> String {
    let re = pandoc_citation_regex();
    let stripped = re.replace_all(input, "");
    normalize_text(&stripped)
}

fn pandoc_citation_regex() -> Regex {
    Regex::new(r"\[[^\[\]]*@[A-Za-z0-9_:.#$%&\-+?<>~/]+[^\[\]]*\]").expect("valid citation regex")
}

#[derive(Debug, Clone)]
struct MdBlock {
    kind: MarkdownBlockKind,
    heading_path: Vec<String>,
    ordinal: u32,
    lines: LineSpan,
    text: String,
    raw_slice: String,
}

fn locate_markdown_block(
    source: &str,
    target_heading_path: &[String],
    target_kind: MarkdownBlockKind,
    target_ordinal: u32,
    quote_exact: &str,
) -> Option<LineSpan> {
    let line_ranges = line_byte_ranges(source);
    let (body, body_offset) = strip_yaml_frontmatter(source);
    let blocks = collect_md_blocks(body, body_offset, &line_ranges);
    let norm_quote = normalize_text(quote_exact);

    let mut scored: Vec<(f64, LineSpan)> = Vec::new();
    for block in blocks {
        let plain_norm = normalize_text(&block.text);
        let raw_norm = normalize_text(&block.raw_slice);

        let matches_text = if norm_quote.is_empty() {
            block.kind == target_kind
                && block.heading_path == target_heading_path
                && block.ordinal == target_ordinal
        } else {
            plain_norm == norm_quote
                || raw_norm == norm_quote
                || plain_norm.contains(&norm_quote)
                || raw_norm.contains(&norm_quote)
        };
        if !matches_text {
            continue;
        }

        let mut score = 0.0;
        if block.kind == target_kind {
            score += 0.35;
        }
        if block.heading_path == target_heading_path {
            score += 0.35;
        }
        if plain_norm == norm_quote || raw_norm == norm_quote {
            score += 0.20;
        } else {
            score += 0.10;
        }
        let ord_delta = block.ordinal.abs_diff(target_ordinal) as f64;
        score += 0.10 / (1.0 + ord_delta);

        scored.push((score, block.lines));
    }

    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored.first().map(|(_, lines)| *lines)
}

fn collect_md_blocks(
    body: &str,
    body_offset: usize,
    line_ranges: &[(usize, usize)],
) -> Vec<MdBlock> {
    struct Active {
        kind: MarkdownBlockKind,
        heading_path: Vec<String>,
        start_byte: usize,
        text: String,
        heading_level: Option<HeadingLevel>,
        has_display_math: bool,
        has_other: bool,
    }

    let mut heading_stack: Vec<(u8, String)> = Vec::new();
    let mut stack: Vec<Active> = Vec::new();
    let mut counts: HashMap<(Vec<String>, MarkdownBlockKind), u32> = HashMap::new();
    let mut out = Vec::new();

    for (event, range) in Parser::new_ext(body, Options::all()).into_offset_iter() {
        let abs_start = body_offset + range.start;
        let abs_end = body_offset + range.end;
        let cur_headings: Vec<String> = heading_stack.iter().map(|(_, t)| t.clone()).collect();

        match event {
            Event::Start(tag) => match tag {
                Tag::Heading { level, .. } => stack.push(Active {
                    kind: MarkdownBlockKind::Heading,
                    heading_path: cur_headings,
                    start_byte: abs_start,
                    text: String::new(),
                    heading_level: Some(level),
                    has_display_math: false,
                    has_other: false,
                }),
                Tag::Paragraph => {
                    if !stack.iter().any(|b| {
                        matches!(
                            b.kind,
                            MarkdownBlockKind::ListItem | MarkdownBlockKind::Blockquote
                        )
                    }) {
                        stack.push(Active {
                            kind: MarkdownBlockKind::Paragraph,
                            heading_path: cur_headings,
                            start_byte: abs_start,
                            text: String::new(),
                            heading_level: None,
                            has_display_math: false,
                            has_other: false,
                        });
                    }
                }
                Tag::Item => stack.push(Active {
                    kind: MarkdownBlockKind::ListItem,
                    heading_path: cur_headings,
                    start_byte: abs_start,
                    text: String::new(),
                    heading_level: None,
                    has_display_math: false,
                    has_other: false,
                }),
                Tag::CodeBlock(_) => stack.push(Active {
                    kind: MarkdownBlockKind::CodeBlock,
                    heading_path: cur_headings,
                    start_byte: abs_start,
                    text: String::new(),
                    heading_level: None,
                    has_display_math: false,
                    has_other: false,
                }),
                Tag::BlockQuote(_) => stack.push(Active {
                    kind: MarkdownBlockKind::Blockquote,
                    heading_path: cur_headings,
                    start_byte: abs_start,
                    text: String::new(),
                    heading_level: None,
                    has_display_math: false,
                    has_other: false,
                }),
                Tag::Table(_) => stack.push(Active {
                    kind: MarkdownBlockKind::Table,
                    heading_path: cur_headings,
                    start_byte: abs_start,
                    text: String::new(),
                    heading_level: None,
                    has_display_math: false,
                    has_other: false,
                }),
                _ => {}
            },
            Event::End(end_tag) => {
                let matches_top = stack.last().is_some_and(|top| {
                    matches!(
                        (top.kind, end_tag),
                        (MarkdownBlockKind::Heading, TagEnd::Heading(_))
                            | (MarkdownBlockKind::Paragraph, TagEnd::Paragraph)
                            | (MarkdownBlockKind::ListItem, TagEnd::Item)
                            | (MarkdownBlockKind::CodeBlock, TagEnd::CodeBlock)
                            | (MarkdownBlockKind::Blockquote, TagEnd::BlockQuote(_))
                            | (MarkdownBlockKind::Table, TagEnd::Table)
                    )
                });
                if !matches_top {
                    continue;
                }
                let Some(mut active) = stack.pop() else {
                    continue;
                };
                if active.kind == MarkdownBlockKind::Paragraph
                    && active.has_display_math
                    && !active.has_other
                {
                    active.kind = MarkdownBlockKind::MathBlock;
                }
                if let Some(level) = active.heading_level {
                    let lvl = heading_level_num(level);
                    while heading_stack.last().is_some_and(|(l, _)| *l >= lvl) {
                        heading_stack.pop();
                    }
                    heading_stack.push((lvl, active.text.trim().to_string()));
                    active.heading_path = heading_stack.iter().map(|(_, t)| t.clone()).collect();
                }

                let lines = bytes_to_line_span(line_ranges, active.start_byte, abs_end);
                let ord_ref = counts
                    .entry((active.heading_path.clone(), active.kind))
                    .or_insert(0);
                let ordinal = *ord_ref;
                *ord_ref += 1;

                out.push(MdBlock {
                    kind: active.kind,
                    heading_path: active.heading_path,
                    ordinal,
                    lines,
                    text: active.text.trim().to_string(),
                    raw_slice: body[range.start..range.end].trim().to_string(),
                });
            }
            Event::Text(t) | Event::Code(t) | Event::InlineMath(t) => {
                for active in &mut stack {
                    active.text.push_str(&t);
                    if !t.trim().is_empty() {
                        active.has_other = true;
                    }
                }
            }
            Event::DisplayMath(m) => {
                for active in &mut stack {
                    active.text.push_str(&m);
                    active.has_display_math = true;
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                for active in &mut stack {
                    active.text.push('\n');
                }
            }
            _ => {}
        }
    }

    out
}

fn heading_level_num(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

fn heading_bonus_at(
    points: &[(usize, Vec<String>)],
    orig_byte: usize,
    outline_path: &[String],
) -> f64 {
    if outline_path.is_empty() {
        return 0.5;
    }
    let Some(target) = outline_path.last() else {
        return 0.5;
    };
    let target_norm = normalize_heading_title(target);
    let idx = points.partition_point(|(off, _)| *off <= orig_byte);
    let Some((_, path)) = idx.checked_sub(1).and_then(|i| points.get(i)) else {
        return 0.0;
    };
    if path
        .last()
        .is_some_and(|h| normalize_heading_title(h) == target_norm)
    {
        1.0
    } else if path
        .iter()
        .any(|h| normalize_heading_title(h) == target_norm)
    {
        0.75
    } else {
        0.0
    }
}
