use std::fmt;
use std::ops::{Deref, Range};
use std::path::Path;
use std::sync::Arc;

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, LineSpan, MarkdownBlockKind, MediaType,
    SafeRelativePath, SourceConfidence, SourceHint,
};
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use regex::Regex;

use crate::error::ResolverError;
use crate::heading_path::HeadingPath;
use crate::pipeline::SourceResolver;
use crate::util::{
    bytes_to_line_span, canonicalize_workspace_root, jail_external_or_rel_path, line_byte_ranges,
    normalize_char_stream, normalize_text, read_bounded_to_string, resolve_jailed_path,
    score_affix_context,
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

/// Splits optional leading YAML front matter (`---\n...\n---`), returning `(body, body_byte_offset)`.
fn strip_yaml_frontmatter(source: &str) -> (&str, usize) {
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

/// Parses the Markdown after any leading front matter, with event ranges into `source`.
///
/// pulldown-cmark's own metadata-block options would also take a `---` rule followed by text
/// and a later `---` anywhere in the document for front matter, which the viewer does not.
fn markdown_events(source: &str) -> impl Iterator<Item = (Event<'_>, Range<usize>)> {
    let (body, offset) = strip_yaml_frontmatter(source);
    let options = Options::all()
        - Options::ENABLE_YAML_STYLE_METADATA_BLOCKS
        - Options::ENABLE_PLUSES_DELIMITED_METADATA_BLOCKS;
    Parser::new_ext(body, options)
        .into_offset_iter()
        .map(move |(event, range)| (event, range.start + offset..range.end + offset))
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

    let mut plain_chars: Vec<(usize, char)> = Vec::with_capacity(source.len());
    let mut heading_stack: Vec<(u8, HeadingPath)> = Vec::new();
    let mut heading_points: Vec<(usize, HeadingPath)> = Vec::new();
    let mut in_heading: Option<(u8, usize, String)> = None;

    for (event, range) in markdown_events(source) {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                in_heading = Some((level as u8, range.start, String::new()));
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some((lvl, start_off, title)) = in_heading.take() {
                    while heading_stack.last().is_some_and(|(l, _)| *l >= lvl) {
                        heading_stack.pop();
                    }
                    let path = heading_stack
                        .last()
                        .map(|(_, p)| p.clone())
                        .unwrap_or_default()
                        .child(normalize_text(&title));
                    heading_stack.push((lvl, path.clone()));
                    heading_points.push((start_off, path));
                }
                plain_chars.push((range.end, ' '));
            }
            Event::End(
                TagEnd::Paragraph
                | TagEnd::Item
                | TagEnd::CodeBlock
                | TagEnd::Table
                | TagEnd::TableRow
                | TagEnd::BlockQuote(_),
            ) => {
                plain_chars.push((range.end, ' '));
            }
            Event::End(TagEnd::TableCell) => {
                plain_chars.push((range.end, ' '));
            }
            Event::Text(txt) => {
                if let Some((_, _, ref mut heading_buf)) = in_heading {
                    heading_buf.push_str(&txt);
                }
                for (rel_off, ch) in txt.char_indices() {
                    plain_chars.push((range.start + rel_off, ch));
                }
            }
            Event::Code(txt) | Event::InlineMath(txt) | Event::DisplayMath(txt) => {
                if let Some((_, _, ref mut heading_buf)) = in_heading {
                    heading_buf.push_str(&txt);
                }
                let inner_offset = if matches!(source[range.start..].chars().next(), Some('`' | '$')) {
                    range.start + 1
                } else {
                    range.start
                };
                for (rel_off, ch) in txt.char_indices() {
                    plain_chars.push((inner_offset + rel_off, ch));
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                plain_chars.push((range.start, '\n'));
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

fn locate_markdown_block(
    source: &str,
    target_heading_path: &[String],
    target_kind: MarkdownBlockKind,
    target_ordinal: u32,
    quote_exact: &str,
) -> Option<LineSpan> {
    let norm_quote = normalize_text(quote_exact);

    let mut scored: Vec<(f64, LineSpan)> = Vec::new();
    for block in parse_markdown_blocks(source) {
        let plain_norm = normalize_text(&block.plain_text);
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

/// A block of a Markdown document, numbered as the Markdown viewer numbers it.
#[derive(Debug, Clone)]
pub struct ParsedMarkdownBlock {
    pub kind: MarkdownBlockKind,
    /// Titles of the enclosing headings; a heading's own path ends with its title.
    pub heading_path: Vec<String>,
    /// The heading path in effect where the block starts, before a heading adds its own title.
    pub parent_heading_path: Vec<String>,
    /// Position among the blocks the viewer draws, counted across the document.
    pub ordinal: u32,
    pub lines: LineSpan,
    pub start_byte: usize,
    pub end_byte: usize,
    pub plain_text: SharedStr,
    pub raw_slice: SharedStr,
}

/// A slice of a string that the blocks of one document share, so that nested blocks do not each
/// copy the text they have in common.
#[derive(Clone)]
pub struct SharedStr {
    buf: Arc<str>,
    range: Range<usize>,
}

impl SharedStr {
    fn trimmed(buf: &Arc<str>, range: Range<usize>) -> Self {
        let s = &buf[range.clone()];
        let start = range.start + (s.len() - s.trim_start().len());
        Self {
            buf: buf.clone(),
            range: start..start + s.trim().len(),
        }
    }
}

impl Deref for SharedStr {
    type Target = str;
    fn deref(&self) -> &str {
        &self.buf[self.range.clone()]
    }
}

impl fmt::Debug for SharedStr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&**self, f)
    }
}

/// Blocks nested deeper than this are not listed; their text still belongs to the blocks around
/// them. Callers scan the text of every block, so this bounds their work at this many times the
/// document's size.
const MAX_BLOCK_DEPTH: usize = 16;

/// Splits `text` into the blocks that `AnchorSelector::MarkdownBlock` addresses, in document order.
pub fn parse_markdown_blocks(text: &str) -> Vec<ParsedMarkdownBlock> {
    struct Active {
        kind: MarkdownBlockKind,
        heading_level: Option<HeadingLevel>,
        parent_heading_path: HeadingPath,
        start_byte: usize,
        text_start: usize,
        display_math_before: usize,
        other_content_before: usize,
    }
    /// Where a block's text lies: in `log`, in `tables`, or in the source itself.
    enum Buf {
        Log,
        Tables,
        Source,
    }
    struct Done {
        kind: MarkdownBlockKind,
        heading_path: HeadingPath,
        parent_heading_path: HeadingPath,
        start_byte: usize,
        end_byte: usize,
        text: (Buf, Range<usize>),
    }

    // The text of every open block is the part of `log` appended since it started, except that a
    // table also separates its cells; tables do not nest, so the open one keeps its own copy.
    let mut log = String::new();
    let mut tables = String::new();
    let mut table: Option<String> = None;
    let mut display_math_seen = 0;
    let mut other_content_seen = 0;
    let mut open_containers = 0;
    let mut heading_stack: Vec<(u8, HeadingPath)> = Vec::new();
    let mut stack: Vec<Active> = Vec::new();
    let mut done: Vec<Done> = Vec::new();
    let current_path = |stack: &[(u8, HeadingPath)]| {
        stack.last().map(|(_, p)| p.clone()).unwrap_or_default()
    };
    let is_container =
        |kind| matches!(kind, MarkdownBlockKind::ListItem | MarkdownBlockKind::Blockquote);

    for (event, range) in markdown_events(text) {
        match event {
            Event::Start(tag) => {
                let (kind, heading_level) = match tag {
                    Tag::Heading { level, .. } => (MarkdownBlockKind::Heading, Some(level)),
                    Tag::Paragraph if open_containers == 0 => (MarkdownBlockKind::Paragraph, None),
                    Tag::Item => (MarkdownBlockKind::ListItem, None),
                    Tag::CodeBlock(_) => (MarkdownBlockKind::CodeBlock, None),
                    Tag::BlockQuote(_) => (MarkdownBlockKind::Blockquote, None),
                    Tag::Table(_) => (MarkdownBlockKind::Table, None),
                    Tag::HtmlBlock | Tag::FootnoteDefinition(_) => {
                        (MarkdownBlockKind::Other, None)
                    }
                    _ => continue,
                };
                if kind == MarkdownBlockKind::Table {
                    table = Some(String::new());
                }
                if is_container(kind) {
                    open_containers += 1;
                }
                stack.push(Active {
                    kind,
                    heading_level,
                    parent_heading_path: current_path(&heading_stack),
                    start_byte: range.start,
                    text_start: log.len(),
                    display_math_before: display_math_seen,
                    other_content_before: other_content_seen,
                });
            }
            Event::End(tag_end) => {
                let matches_top = stack.last().is_some_and(|top| {
                    matches!(
                        (top.kind, tag_end),
                        (MarkdownBlockKind::Heading, TagEnd::Heading(_))
                            | (MarkdownBlockKind::Paragraph, TagEnd::Paragraph)
                            | (MarkdownBlockKind::ListItem, TagEnd::Item)
                            | (MarkdownBlockKind::CodeBlock, TagEnd::CodeBlock)
                            | (MarkdownBlockKind::Blockquote, TagEnd::BlockQuote(_))
                            | (MarkdownBlockKind::Table, TagEnd::Table)
                            | (
                                MarkdownBlockKind::Other,
                                TagEnd::HtmlBlock | TagEnd::FootnoteDefinition
                            )
                    )
                });
                if !matches_top {
                    if matches!(
                        tag_end,
                        TagEnd::TableCell | TagEnd::TableRow | TagEnd::TableHead
                    ) {
                        if let Some(t) = table.as_mut().filter(|t| !t.ends_with(' ')) {
                            t.push(' ');
                        }
                    }
                    continue;
                }
                let Some(active) = stack.pop() else {
                    continue;
                };
                if is_container(active.kind) {
                    open_containers -= 1;
                }
                let mut kind = active.kind;
                if kind == MarkdownBlockKind::Paragraph
                    && display_math_seen != active.display_math_before
                    && other_content_seen == active.other_content_before
                {
                    kind = MarkdownBlockKind::MathBlock;
                }
                let text_range = if kind == MarkdownBlockKind::Table {
                    let start = tables.len();
                    tables.push_str(&table.take().unwrap_or_default());
                    (Buf::Tables, start..tables.len())
                } else {
                    (Buf::Log, active.text_start..log.len())
                };
                if let Some(level) = active.heading_level {
                    let lvl = level as u8;
                    while heading_stack.last().is_some_and(|(l, _)| *l >= lvl) {
                        heading_stack.pop();
                    }
                    let title = log[text_range.1.clone()].trim().to_string();
                    let path = current_path(&heading_stack).child(title);
                    heading_stack.push((lvl, path));
                }
                if stack.len() < MAX_BLOCK_DEPTH {
                    done.push(Done {
                        kind,
                        heading_path: current_path(&heading_stack),
                        parent_heading_path: active.parent_heading_path,
                        start_byte: active.start_byte,
                        end_byte: range.end,
                        text: text_range,
                    });
                }
            }
            Event::Text(t)
            | Event::Code(t)
            | Event::InlineMath(t)
            | Event::Html(t)
            | Event::InlineHtml(t) => {
                if !stack.is_empty() {
                    log.push_str(&t);
                    if let Some(table) = &mut table {
                        table.push_str(&t);
                    }
                    if !t.trim().is_empty() {
                        other_content_seen += 1;
                    }
                }
            }
            Event::DisplayMath(m) => {
                let start = log.len();
                log.push_str(&m);
                if let Some(table) = &mut table {
                    table.push_str(&m);
                }
                if stack.is_empty() {
                    let path = current_path(&heading_stack);
                    done.push(Done {
                        kind: MarkdownBlockKind::MathBlock,
                        heading_path: path.clone(),
                        parent_heading_path: path,
                        start_byte: range.start,
                        end_byte: range.end,
                        text: (Buf::Log, start..log.len()),
                    });
                } else {
                    display_math_seen += 1;
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                for t in [Some(&mut log), table.as_mut()].into_iter().flatten() {
                    if !t.ends_with('\n') && !t.ends_with(' ') {
                        t.push('\n');
                    }
                }
            }
            Event::Rule => {
                let path = current_path(&heading_stack);
                done.push(Done {
                    kind: MarkdownBlockKind::ThematicBreak,
                    heading_path: path.clone(),
                    parent_heading_path: path,
                    start_byte: range.start,
                    end_byte: range.end,
                    text: (Buf::Source, range),
                });
            }
            _ => {}
        }
    }

    let lines = line_byte_ranges(text);
    let log: Arc<str> = log.into();
    let tables: Arc<str> = tables.into();
    let source: Arc<str> = text.into();
    let mut blocks: Vec<ParsedMarkdownBlock> = done
        .into_iter()
        .map(|d| {
            let (buf, range) = d.text;
            let buf = match buf {
                Buf::Log => &log,
                Buf::Tables => &tables,
                Buf::Source => &source,
            };
            ParsedMarkdownBlock {
                kind: d.kind,
                heading_path: d.heading_path.to_vec(),
                parent_heading_path: d.parent_heading_path.to_vec(),
                ordinal: 0,
                lines: bytes_to_line_span(&lines, d.start_byte, d.end_byte),
                start_byte: d.start_byte,
                end_byte: d.end_byte,
                plain_text: SharedStr::trimmed(buf, range),
                raw_slice: SharedStr::trimmed(&source, d.start_byte..d.end_byte),
            }
        })
        .collect();
    number_blocks_like_the_viewer(&mut blocks);
    blocks
}

/// Numbers `blocks` in document order the way the viewer does: a blockquote is one block, so
/// the blocks inside it share its number.
fn number_blocks_like_the_viewer(blocks: &mut [ParsedMarkdownBlock]) {
    blocks.sort_by_key(|b| b.start_byte);
    let mut next = 0;
    let mut quote_end = 0;
    for block in blocks {
        if block.start_byte < quote_end {
            block.ordinal = next - 1;
            continue;
        }
        block.ordinal = next;
        next += 1;
        if block.kind == MarkdownBlockKind::Blockquote {
            quote_end = block.end_byte;
        }
    }
}

fn heading_bonus_at(
    points: &[(usize, HeadingPath)],
    orig_byte: usize,
    outline_path: &[String],
) -> f64 {
    let idx = points.partition_point(|(off, _)| *off <= orig_byte);
    idx.checked_sub(1)
        .map(|i| points[i].1.clone())
        .unwrap_or_default()
        .outline_match_bonus(outline_path)
}
