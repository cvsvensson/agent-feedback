use std::collections::HashMap;
use std::fs;
use std::path::Path;

use feedback_domain::{
    extract_text_quote, utf8_byte_to_utf16_col, AnchorDriftStatus, AnchorResolution,
    AnchorSelector, ArtifactTarget, DiffBasis, DiffChangeKind, DiffHunk, DiffLineKind, DiffSide,
    FeedbackItem, LineSpan, MarkdownBlockKind, NormRect, PdfPageHighlight, SafeRelativePath,
    Sha256Hex, SourceConfidence, TextQuote, DEFAULT_QUOTE_CONTEXT_CHARS,
};
use feedback_resolvers::locate_pdf_quote;
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::git::{resolve_jailed_path, CliGitProvider};

const MIN_SHIFT_SCORE: f64 = 0.70;
/// The only occurrence of a quote is taken when the context on one side of it is intact, as
/// after lines are inserted or removed right next to it.
const MIN_SINGLE_MATCH_SCORE: f64 = 0.45;
const AMBIGUITY_MARGIN: f64 = 0.10;
const MIN_BOOKEND_TAIL_CHARS: usize = 20;

/// Cached workspace file bytes and digest for batch `list_feedback` re-anchoring.
#[derive(Debug, Clone)]
pub struct CachedArtifactBytes {
    pub bytes: Vec<u8>,
    pub sha256: Sha256Hex,
}

/// Stateful helper wrapping [`CliGitProvider`] for Wave R2 `feedback-app` integration.
#[derive(Debug, Default, Clone, Copy)]
pub struct GitAnchorReconciler {
    git: CliGitProvider,
}

impl GitAnchorReconciler {
    pub fn new() -> Self {
        Self {
            git: CliGitProvider::new(),
        }
    }

    pub fn resolve(
        &self,
        workspace_root: &Path,
        item: &FeedbackItem,
        file_cache: &mut HashMap<String, Option<CachedArtifactBytes>>,
    ) -> AnchorResolution {
        reanchor_item_with_cache(workspace_root, item, Some(&self.git), file_cache)
    }
}

/// Computes live ephemeral drift detection and re-anchoring for a [`FeedbackItem`]
/// (`DESIGN.md §4.2`) without mutating persisted thread state.
pub fn reanchor_item(
    workspace_root: &Path,
    item: &FeedbackItem,
    git: Option<&CliGitProvider>,
) -> AnchorResolution {
    let mut cache = HashMap::new();
    reanchor_item_with_cache(workspace_root, item, git, &mut cache)
}

/// Batch-friendly variant of [`reanchor_item`] sharing a file read cache across threads.
pub fn reanchor_item_with_cache(
    workspace_root: &Path,
    item: &FeedbackItem,
    git: Option<&CliGitProvider>,
    file_cache: &mut HashMap<String, Option<CachedArtifactBytes>>,
) -> AnchorResolution {
    match &item.anchor.target {
        ArtifactTarget::ExternalArtifact { .. } => {
            AnchorResolution::exact(item.anchor.selector.clone())
        }
        ArtifactTarget::GitDiffEntry { .. } => {
            let default_git = CliGitProvider::new();
            let provider = git.unwrap_or(&default_git);
            reanchor_git_diff(workspace_root, &item.anchor.target, &item.anchor.selector, provider)
        }
        ArtifactTarget::WorkspaceFile { path, sha256, .. } => {
            let Some(file) = load_cached_file(workspace_root, path, file_cache) else {
                return detached(format!("workspace file `{path}` is missing or unreadable"));
            };

            if sha256.as_ref() == Some(&file.sha256) {
                return AnchorResolution::exact(item.anchor.selector.clone());
            }

            match &item.anchor.selector {
                AnchorSelector::WholeArtifact => {
                    AnchorResolution::exact(AnchorSelector::WholeArtifact)
                }
                AnchorSelector::TextRange {
                    lines,
                    quote,
                    heading_or_symbol_path,
                } => {
                    let Ok(text) = std::str::from_utf8(&file.bytes) else {
                        return detached("workspace file is not valid UTF-8");
                    };
                    reanchor_text_range(text, lines, quote, sha256.is_some(), |new_lines| {
                        AnchorSelector::TextRange {
                            lines: new_lines,
                            quote: quote.clone(),
                            heading_or_symbol_path: heading_or_symbol_path.clone(),
                        }
                    })
                }
                AnchorSelector::MarkdownBlock {
                    heading_path,
                    block_kind,
                    block_ordinal,
                    quote,
                    source_lines,
                } => {
                    let Ok(text) = std::str::from_utf8(&file.bytes) else {
                        return detached("workspace markdown file is not valid UTF-8");
                    };
                    reanchor_markdown_block(
                        text,
                        heading_path,
                        *block_kind,
                        *block_ordinal,
                        quote,
                        *source_lines,
                        sha256.is_some(),
                    )
                }
                AnchorSelector::PdfText {
                    segments,
                    quote,
                    outline_path,
                } => reanchor_pdf_text(&file.bytes, segments, quote, outline_path),
                AnchorSelector::SpatialRegion {
                    page,
                    diff_side,
                    geometry,
                    viewport,
                    snapshot,
                    context_snapshot,
                    nearby_text,
                    outline_path,
                } => reanchor_spatial_workspace(
                    &file.bytes,
                    sha256.is_some(),
                    *page,
                    *diff_side,
                    *geometry,
                    *viewport,
                    snapshot.clone(),
                    context_snapshot.clone(),
                    nearby_text.as_deref(),
                    outline_path,
                ),
                AnchorSelector::DiffRange { .. } => {
                    detached("DiffRange selector cannot target WorkspaceFile")
                }
            }
        }
    }
}

/// Normalizes extracted PDF text or quotes symmetrically:
/// NFKC ligature expansion (`ﬁ -> fi`), line-break de-hyphenation, and whitespace collapse.
pub fn normalize_pdf_text(input: &str) -> String {
    let nfkc: String = input
        .nfkc()
        .filter(|&c| c != '\u{00AD}' && c != '\u{200B}')
        .collect();
    let unified = if nfkc.contains('\r') {
        nfkc.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        nfkc
    };
    let dehyphenated = dehyphenate_line_breaks(&unified);
    collapse_whitespace(&dehyphenated)
}

fn dehyphenate_line_breaks(text: &str) -> String {
    let re = Regex::new(r"([[:alpha:]])-\s*\n\s*([[:alpha:]])").expect("valid dehyphenation regex");
    re.replace_all(text, "$1$2").into_owned()
}

fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !out.is_empty() && !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn load_cached_file<'a>(
    workspace_root: &Path,
    path: &SafeRelativePath,
    cache: &'a mut HashMap<String, Option<CachedArtifactBytes>>,
) -> Option<&'a CachedArtifactBytes> {
    let key = path.as_str().to_string();
    if !cache.contains_key(&key) {
        let loaded = resolve_jailed_path(workspace_root, path)
            .ok()
            .and_then(|abs| fs::read(abs).ok())
            .map(|bytes| CachedArtifactBytes {
                sha256: Sha256Hex::hash_bytes(&bytes),
                bytes,
            });
        cache.insert(key.clone(), loaded);
    }
    cache.get(&key).and_then(|entry| entry.as_ref())
}

// ============================================================================
// TextRange re-anchoring (exact -> scored shift -> bookends -> detached)
// ============================================================================

fn reanchor_text_range<F>(
    text: &str,
    orig_lines: &LineSpan,
    quote: &TextQuote,
    had_sha256: bool,
    build_selector: F,
) -> AnchorResolution
where
    F: Fn(LineSpan) -> AnchorSelector,
{
    let lines = line_byte_ranges(text);

    // 1) Exact match at original lines.
    if let Ok(current) = extract_text_quote(text, orig_lines, 0) {
        if !quote.exact.is_empty()
            && (current.exact == quote.exact
                || normalize_crlf(&current.exact) == normalize_crlf(&quote.exact))
        {
            return AnchorResolution::exact(build_selector(*orig_lines));
        }
    }

    if quote.exact.is_empty() {
        if (orig_lines.end_line as usize) <= lines.len() {
            return AnchorResolution {
                status: if had_sha256 {
                    AnchorDriftStatus::ModifiedInPlace
                } else {
                    AnchorDriftStatus::Exact
                },
                confidence: SourceConfidence::Heuristic,
                resolved_selector: Some(build_selector(*orig_lines)),
                note: None,
            };
        }
        return detached("anchored line span no longer exists");
    }

    let whole_lines = orig_lines.start_col.is_none() && orig_lines.end_col.is_none();

    // 2) Search all exact occurrences of `quote.exact` and score via affixes + proximity.
    let matches = find_exact_occurrences(text, &quote.exact);
    if !matches.is_empty() {
        return score_and_select_quote_matches(
            text,
            &lines,
            &matches,
            quote,
            orig_lines.start_line,
            whole_lines,
            &build_selector,
        );
    }

    // 3) In-place edit detection via prefix/suffix bookends within max(4 * exact.len, 500) chars.
    if let Some(bookend_span) =
        detect_bookend_span(text, &lines, quote, orig_lines.start_line, whole_lines)
    {
        return AnchorResolution {
            status: AnchorDriftStatus::ModifiedInPlace,
            confidence: SourceConfidence::High,
            resolved_selector: Some(build_selector(bookend_span)),
            note: Some("anchored text was modified between intact surrounding context".to_string()),
        };
    }

    detached("anchored quote was deleted or modified beyond recovery")
}

fn score_and_select_quote_matches<F>(
    text: &str,
    lines: &[(usize, usize)],
    matches: &[(usize, usize)],
    quote: &TextQuote,
    orig_start_line: u32,
    whole_lines: bool,
    build_selector: &F,
) -> AnchorResolution
where
    F: Fn(LineSpan) -> AnchorSelector,
{
    let total_candidates = matches.len();
    let mut scored: Vec<(f64, LineSpan)> = Vec::with_capacity(total_candidates);

    for &(start_byte, end_byte) in matches {
        let Some(span) = bytes_to_line_span(text, lines, start_byte, end_byte, whole_lines) else {
            continue;
        };
        let score = score_match_context(
            text,
            start_byte,
            end_byte,
            span.start_line,
            orig_start_line,
            quote,
            total_candidates,
        );
        scored.push((score, span));
    }

    if scored.is_empty() {
        return detached("matched quote could not be mapped to valid line span");
    }

    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a.1.start_line
                    .abs_diff(orig_start_line)
                    .cmp(&b.1.start_line.abs_diff(orig_start_line))
            })
    });

    let (best_score, best_span) = scored[0];
    let min_score = if scored.len() == 1 {
        MIN_SINGLE_MATCH_SCORE
    } else {
        MIN_SHIFT_SCORE
    };
    if best_score < min_score {
        return AnchorResolution {
            status: AnchorDriftStatus::Ambiguous,
            confidence: SourceConfidence::Heuristic,
            resolved_selector: None,
            note: Some(format!(
                "{} candidate matches found; best context score {:.2} < {:.2}",
                scored.len(),
                best_score,
                min_score
            )),
        };
    }

    if scored.len() > 1 {
        let second_score = scored[1].0;
        if second_score >= MIN_SHIFT_SCORE && (best_score - second_score) < AMBIGUITY_MARGIN {
            return AnchorResolution {
                status: AnchorDriftStatus::Ambiguous,
                confidence: SourceConfidence::Heuristic,
                resolved_selector: None,
                note: Some(format!(
                    "{} indistinguishable candidate matches found",
                    scored.len()
                )),
            };
        }
    }

    AnchorResolution {
        status: AnchorDriftStatus::Shifted,
        confidence: SourceConfidence::High,
        resolved_selector: Some(build_selector(best_span)),
        note: None,
    }
}

fn score_match_context(
    text: &str,
    start_byte: usize,
    end_byte: usize,
    candidate_line: u32,
    orig_line: u32,
    quote: &TextQuote,
    total_candidates: usize,
) -> f64 {
    let line_delta = candidate_line.abs_diff(orig_line) as f64;
    let proximity = 1.0 / (1.0 + line_delta / 50.0);

    let prefix_chars = quote.prefix.chars().count();
    let suffix_chars = quote.suffix.chars().count();

    let actual_prefix = tail_chars(&text[..start_byte], prefix_chars.max(DEFAULT_QUOTE_CONTEXT_CHARS));
    let actual_suffix = head_chars(&text[end_byte..], suffix_chars.max(DEFAULT_QUOTE_CONTEXT_CHARS));

    let norm_q_prefix = normalize_crlf(&quote.prefix);
    let norm_a_prefix = normalize_crlf(actual_prefix);
    let norm_q_suffix = normalize_crlf(&quote.suffix);
    let norm_a_suffix = normalize_crlf(actual_suffix);

    let prefix_sim = if norm_q_prefix.is_empty() {
        None
    } else {
        let denom = norm_q_prefix.chars().count().max(1) as f64;
        Some(common_suffix_chars(&norm_q_prefix, &norm_a_prefix) as f64 / denom)
    };

    let suffix_sim = if norm_q_suffix.is_empty() {
        None
    } else {
        let denom = norm_q_suffix.chars().count().max(1) as f64;
        Some(common_prefix_chars(&norm_q_suffix, &norm_a_suffix) as f64 / denom)
    };

    match (prefix_sim, suffix_sim) {
        (Some(p), Some(s)) => 0.45 * p + 0.45 * s + 0.10 * proximity,
        (Some(p), None) => 0.90 * p + 0.10 * proximity,
        (None, Some(s)) => 0.90 * s + 0.10 * proximity,
        (None, None) => {
            if total_candidates == 1 {
                0.90 + 0.10 * proximity
            } else {
                0.10 * proximity
            }
        }
    }
}

fn detect_bookend_span(
    text: &str,
    lines: &[(usize, usize)],
    quote: &TextQuote,
    orig_start_line: u32,
    whole_lines: bool,
) -> Option<LineSpan> {
    let max_gap_chars = (4 * quote.exact.chars().count()).max(500);
    let has_prefix = !quote.prefix.is_empty();
    let has_suffix = !quote.suffix.is_empty();

    if !has_prefix && !has_suffix {
        return None;
    }

    let prefix_anchors = if has_prefix {
        find_prefix_end_offsets(text, &quote.prefix)
    } else {
        vec![0]
    };
    let suffix_anchors = if has_suffix {
        find_suffix_start_offsets(text, &quote.suffix)
    } else {
        vec![text.len()]
    };

    if prefix_anchors.is_empty() || suffix_anchors.is_empty() {
        return None;
    }

    let mut best: Option<(f64, LineSpan)> = None;

    for &(p_end, p_score) in prefix_anchors_scored(&prefix_anchors, text, &quote.prefix, has_prefix).iter() {
        for &(s_start, s_score) in suffix_anchors_scored(&suffix_anchors, text, &quote.suffix, has_suffix).iter() {
            if s_start <= p_end {
                continue;
            }
            let gap_chars = text[p_end..s_start].chars().count();
            if gap_chars > max_gap_chars {
                continue;
            }
            let Some(span) = bytes_to_line_span(text, lines, p_end, s_start, whole_lines) else {
                continue;
            };
            let line_delta = span.start_line.abs_diff(orig_start_line) as f64;
            let proximity = 1.0 / (1.0 + line_delta / 50.0);
            let total_score = 0.45 * p_score + 0.45 * s_score + 0.10 * proximity;
            if best.is_none_or(|(best_score, _)| total_score > best_score) {
                best = Some((total_score, span));
            }
        }
    }

    best.map(|(_, span)| span)
}

fn prefix_anchors_scored(
    offsets: &[usize],
    text: &str,
    orig_prefix: &str,
    has_prefix: bool,
) -> Vec<(usize, f64)> {
    if !has_prefix {
        return vec![(0, 1.0)];
    }
    let norm_q = normalize_crlf(orig_prefix);
    let denom = norm_q.chars().count().max(1) as f64;
    offsets
        .iter()
        .map(|&end_byte| {
            let actual = tail_chars(&text[..end_byte], norm_q.chars().count().max(DEFAULT_QUOTE_CONTEXT_CHARS));
            let norm_a = normalize_crlf(actual);
            let score = common_suffix_chars(&norm_q, &norm_a) as f64 / denom;
            (end_byte, score)
        })
        .collect()
}

fn suffix_anchors_scored(
    offsets: &[usize],
    text: &str,
    orig_suffix: &str,
    has_suffix: bool,
) -> Vec<(usize, f64)> {
    if !has_suffix {
        return vec![(text.len(), 1.0)];
    }
    let norm_q = normalize_crlf(orig_suffix);
    let denom = norm_q.chars().count().max(1) as f64;
    offsets
        .iter()
        .map(|&start_byte| {
            let actual = head_chars(&text[start_byte..], norm_q.chars().count().max(DEFAULT_QUOTE_CONTEXT_CHARS));
            let norm_a = normalize_crlf(actual);
            let score = common_prefix_chars(&norm_q, &norm_a) as f64 / denom;
            (start_byte, score)
        })
        .collect()
}

fn find_prefix_end_offsets(text: &str, prefix: &str) -> Vec<usize> {
    let full = find_exact_occurrences(text, prefix);
    if !full.is_empty() {
        return full.into_iter().map(|(_, end)| end).collect();
    }
    // Fall back to immediate tail of `prefix` if an outer line far upstream changed.
    let char_len = prefix.chars().count();
    let tail_len = (char_len / 2).max(MIN_BOOKEND_TAIL_CHARS).min(char_len);
    let tail = tail_chars(prefix, tail_len);
    if tail.trim().is_empty() {
        return Vec::new();
    }
    find_exact_occurrences(text, tail)
        .into_iter()
        .map(|(_, end)| end)
        .collect()
}

fn find_suffix_start_offsets(text: &str, suffix: &str) -> Vec<usize> {
    let full = find_exact_occurrences(text, suffix);
    if !full.is_empty() {
        return full.into_iter().map(|(start, _)| start).collect();
    }
    let char_len = suffix.chars().count();
    let head_len = (char_len / 2).max(MIN_BOOKEND_TAIL_CHARS).min(char_len);
    let head = head_chars(suffix, head_len);
    if head.trim().is_empty() {
        return Vec::new();
    }
    find_exact_occurrences(text, head)
        .into_iter()
        .map(|(start, _)| start)
        .collect()
}

fn find_exact_occurrences(text: &str, needle: &str) -> Vec<(usize, usize)> {
    if needle.is_empty() {
        return Vec::new();
    }
    let direct = find_raw_substrings(text, needle);
    if !direct.is_empty() || (!text.contains('\r') && !needle.contains('\r')) {
        return direct;
    }

    // CRLF-resilient fallback: map normalized `\n` offsets back to original byte offsets.
    let (norm_text, byte_map) = normalize_crlf_with_map(text);
    let norm_needle = normalize_crlf(needle);
    if norm_needle.is_empty() {
        return Vec::new();
    }
    find_raw_substrings(&norm_text, &norm_needle)
        .into_iter()
        .filter_map(|(ns, ne)| {
            let orig_s = *byte_map.get(ns)?;
            let orig_e = *byte_map.get(ne)?;
            Some((orig_s, orig_e))
        })
        .collect()
}

fn find_raw_substrings(haystack: &str, needle: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(rel) = haystack[from..].find(needle) {
        let start = from + rel;
        let end = start + needle.len();
        out.push((start, end));
        let step = haystack[start..].chars().next().map_or(1, char::len_utf8);
        from = start + step;
    }
    out
}

fn normalize_crlf_with_map(text: &str) -> (String, Vec<usize>) {
    let bytes = text.as_bytes();
    let mut norm = String::with_capacity(text.len());
    let mut map = Vec::with_capacity(text.len() + 1);
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            i += 1;
            continue;
        }
        let ch = text[i..].chars().next().expect("valid utf8 boundary");
        let len = ch.len_utf8();
        for b in 0..len {
            map.push(i + b);
        }
        norm.push(ch);
        i += len;
    }
    map.push(bytes.len());
    (norm, map)
}

/// Where `lines` of `baseline` are in `current`: found by their text when it occurs exactly once,
/// else the same line numbers limited to the length of `current`.
pub fn relocate_lines(baseline: &str, current: &str, lines: LineSpan) -> LineSpan {
    let line_count = line_byte_ranges(current).len();
    let last = u32::try_from(line_count.max(1)).unwrap_or(u32::MAX);
    let fallback = LineSpan::new(lines.start_line.min(last), lines.end_line.min(last));
    let Ok(quote) = extract_text_quote(baseline, &lines, 0) else {
        return fallback;
    };
    if extract_text_quote(current, &lines, 0).is_ok_and(|now| now.exact == quote.exact) {
        return lines;
    }
    if quote.exact.is_empty() {
        return if lines.end_line as usize <= line_count {
            lines
        } else {
            fallback
        };
    }
    let whole_lines = lines.start_col.is_none() && lines.end_col.is_none();
    match find_quote_spans(current, &quote.exact, whole_lines)[..] {
        [found] => found,
        _ => fallback,
    }
}

/// Every place `quote` occurs in `text`: as a run of whole lines when `whole_lines`, else as
/// any substring.
fn find_quote_spans(text: &str, quote: &str, whole_lines: bool) -> Vec<LineSpan> {
    let lines = line_byte_ranges(text);
    if !whole_lines {
        return find_raw_substrings(text, quote)
            .into_iter()
            .filter_map(|(start, end)| bytes_to_line_span(text, &lines, start, end, false))
            .collect();
    }
    let quote = normalize_crlf(quote);
    let count = quote.split('\n').count();
    lines
        .windows(count)
        .enumerate()
        .filter(|(_, window)| normalize_crlf(&text[window[0].0..window[count - 1].1]) == quote)
        .map(|(idx, _)| LineSpan::new((idx + 1) as u32, (idx + count) as u32))
        .collect()
}

// ============================================================================
// MarkdownBlock re-anchoring (`pulldown-cmark` AST + bookend fallback)
// ============================================================================

#[derive(Debug, Clone)]
struct ParsedMarkdownBlock {
    kind: MarkdownBlockKind,
    heading_path: Vec<String>,
    parent_heading_path: Vec<String>,
    /// Position among the blocks the viewer draws, counted across the document.
    ordinal: u32,
    lines: LineSpan,
    start_byte: usize,
    end_byte: usize,
    plain_text: String,
    raw_slice: String,
}

#[derive(Debug, Clone)]
struct ActiveBlock {
    kind: MarkdownBlockKind,
    heading_path: Vec<String>,
    parent_heading_path: Vec<String>,
    start_byte: usize,
    text: String,
    has_display_math: bool,
    has_other_content: bool,
    heading_level: Option<HeadingLevel>,
}

fn reanchor_markdown_block(
    text: &str,
    target_heading_path: &[String],
    target_kind: MarkdownBlockKind,
    target_ordinal: u32,
    quote: &TextQuote,
    orig_source_lines: Option<LineSpan>,
    had_sha256: bool,
) -> AnchorResolution {
    let blocks = parse_markdown_blocks(text);
    let norm_quote = normalize_ws_and_crlf(&quote.exact);

    let mut candidates: Vec<(f64, &ParsedMarkdownBlock)> = Vec::new();
    for block in &blocks {
        let block_plain_norm = normalize_ws_and_crlf(&block.plain_text);
        let block_raw_norm = normalize_ws_and_crlf(&block.raw_slice);

        let text_match = if norm_quote.is_empty() {
            block.kind == target_kind
                && block.heading_path == target_heading_path
                && block.ordinal == target_ordinal
        } else {
            block_plain_norm == norm_quote
                || block_raw_norm == norm_quote
                || block_plain_norm.contains(&norm_quote)
                || block_raw_norm.contains(&norm_quote)
        };

        if !text_match {
            continue;
        }

        let mut score = 0.0;
        if block.kind == target_kind {
            score += 0.35;
        }
        if block.heading_path == target_heading_path
            || (block.kind == MarkdownBlockKind::Heading
                && block.parent_heading_path == target_heading_path)
        {
            score += 0.35;
        } else if !target_heading_path.is_empty()
            && block
                .heading_path
                .last()
                .is_some_and(|h| target_heading_path.last() == Some(h))
        {
            score += 0.20;
        } else if target_heading_path.is_empty() && block.heading_path.is_empty() {
            score += 0.35;
        }

        if block_plain_norm == norm_quote || block_raw_norm == norm_quote {
            score += 0.20;
        } else {
            score += 0.10;
        }

        let proximity = match orig_source_lines {
            Some(orig) => {
                let delta = block.lines.start_line.abs_diff(orig.start_line) as f64;
                1.0 / (1.0 + delta / 50.0)
            }
            None => {
                let delta = block.ordinal.abs_diff(target_ordinal) as f64;
                1.0 / (1.0 + delta / 5.0)
            }
        };
        let context_score = if quote.prefix.is_empty() && quote.suffix.is_empty() {
            proximity
        } else {
            score_match_context(
                text,
                block.start_byte,
                block.end_byte,
                block.lines.start_line,
                orig_source_lines.map_or(block.lines.start_line, |o| o.start_line),
                quote,
                blocks.len().max(1),
            )
        };
        score += 0.10 * context_score;

        candidates.push((score, block));
    }

    if !candidates.is_empty() {
        candidates.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    a.1.ordinal
                        .abs_diff(target_ordinal)
                        .cmp(&b.1.ordinal.abs_diff(target_ordinal))
                })
        });

        let (best_score, best_block) = candidates[0];
        let ambiguous = candidates.len() > 1
            && (best_score - candidates[1].0).abs() < 0.05
            && best_block.kind == candidates[1].1.kind;

        if ambiguous {
            return AnchorResolution {
                status: AnchorDriftStatus::Ambiguous,
                confidence: SourceConfidence::Heuristic,
                resolved_selector: None,
                note: Some(format!(
                    "{} candidate markdown blocks matched quote",
                    candidates.len()
                )),
            };
        }

        let same_lines = orig_source_lines.is_none_or(|orig| {
            orig.start_line == best_block.lines.start_line
                && orig.end_line == best_block.lines.end_line
        });
        let same_heading = best_block.heading_path == target_heading_path
            || (best_block.kind == MarkdownBlockKind::Heading
                && best_block.parent_heading_path == target_heading_path);
        // This parser and the viewer's can disagree on block boundaries in corner cases, so an
        // unmoved block keeps the ordinal it was stored with.
        let same_ordinal = orig_source_lines.is_some() || best_block.ordinal == target_ordinal;

        let resolved_selector = AnchorSelector::MarkdownBlock {
            heading_path: best_block.heading_path.clone(),
            block_kind: best_block.kind,
            block_ordinal: if same_lines && same_heading {
                target_ordinal
            } else {
                best_block.ordinal
            },
            quote: quote.clone(),
            source_lines: Some(best_block.lines),
        };

        if same_lines && same_heading && same_ordinal {
            return AnchorResolution::exact(resolved_selector);
        }

        return AnchorResolution {
            status: AnchorDriftStatus::Shifted,
            confidence: SourceConfidence::High,
            resolved_selector: Some(resolved_selector),
            note: None,
        };
    }

    // Fall back to TextRange bookend re-anchoring when block text was edited in-place.
    if let Some(orig) = orig_source_lines {
        return reanchor_text_range(text, &orig, quote, had_sha256, |new_lines| {
            AnchorSelector::MarkdownBlock {
                heading_path: target_heading_path.to_vec(),
                block_kind: target_kind,
                block_ordinal: target_ordinal,
                quote: quote.clone(),
                source_lines: Some(new_lines),
            }
        });
    }

    let lines = line_byte_ranges(text);
    if let Some(bookend_span) = detect_bookend_span(text, &lines, quote, 1, true) {
        return AnchorResolution {
            status: AnchorDriftStatus::ModifiedInPlace,
            confidence: SourceConfidence::High,
            resolved_selector: Some(AnchorSelector::MarkdownBlock {
                heading_path: target_heading_path.to_vec(),
                block_kind: target_kind,
                block_ordinal: target_ordinal,
                quote: quote.clone(),
                source_lines: Some(bookend_span),
            }),
            note: Some("markdown block was modified between intact surrounding context".to_string()),
        };
    }

    detached("anchored markdown block could not be located")
}

fn parse_markdown_blocks(text: &str) -> Vec<ParsedMarkdownBlock> {
    let lines = line_byte_ranges(text);
    let mut heading_stack: Vec<(u8, String)> = Vec::new();
    let mut block_stack: Vec<ActiveBlock> = Vec::new();
    let mut blocks = Vec::new();

    for (event, range) in Parser::new_ext(text, Options::all()).into_offset_iter() {
        match event {
            Event::Start(tag) => {
                let current_heading_path: Vec<String> =
                    heading_stack.iter().map(|(_, title)| title.clone()).collect();
                match tag {
                    Tag::Heading { level, .. } => {
                        block_stack.push(ActiveBlock {
                            kind: MarkdownBlockKind::Heading,
                            heading_path: current_heading_path.clone(),
                            parent_heading_path: current_heading_path,
                            start_byte: range.start,
                            text: String::new(),
                            has_display_math: false,
                            has_other_content: false,
                            heading_level: Some(level),
                        });
                    }
                    Tag::Paragraph => {
                        let inside_container = block_stack.iter().any(|b| {
                            matches!(
                                b.kind,
                                MarkdownBlockKind::ListItem | MarkdownBlockKind::Blockquote
                            )
                        });
                        if !inside_container {
                            block_stack.push(ActiveBlock {
                                kind: MarkdownBlockKind::Paragraph,
                                heading_path: current_heading_path.clone(),
                                parent_heading_path: current_heading_path,
                                start_byte: range.start,
                                text: String::new(),
                                has_display_math: false,
                                has_other_content: false,
                                heading_level: None,
                            });
                        }
                    }
                    Tag::Item => {
                        block_stack.push(ActiveBlock {
                            kind: MarkdownBlockKind::ListItem,
                            heading_path: current_heading_path.clone(),
                            parent_heading_path: current_heading_path,
                            start_byte: range.start,
                            text: String::new(),
                            has_display_math: false,
                            has_other_content: false,
                            heading_level: None,
                        });
                    }
                    Tag::CodeBlock(_) => {
                        block_stack.push(ActiveBlock {
                            kind: MarkdownBlockKind::CodeBlock,
                            heading_path: current_heading_path.clone(),
                            parent_heading_path: current_heading_path,
                            start_byte: range.start,
                            text: String::new(),
                            has_display_math: false,
                            has_other_content: false,
                            heading_level: None,
                        });
                    }
                    Tag::BlockQuote(_) => {
                        block_stack.push(ActiveBlock {
                            kind: MarkdownBlockKind::Blockquote,
                            heading_path: current_heading_path.clone(),
                            parent_heading_path: current_heading_path,
                            start_byte: range.start,
                            text: String::new(),
                            has_display_math: false,
                            has_other_content: false,
                            heading_level: None,
                        });
                    }
                    Tag::Table(_) => {
                        block_stack.push(ActiveBlock {
                            kind: MarkdownBlockKind::Table,
                            heading_path: current_heading_path.clone(),
                            parent_heading_path: current_heading_path,
                            start_byte: range.start,
                            text: String::new(),
                            has_display_math: false,
                            has_other_content: false,
                            heading_level: None,
                        });
                    }
                    Tag::HtmlBlock | Tag::FootnoteDefinition(_) => {
                        block_stack.push(ActiveBlock {
                            kind: MarkdownBlockKind::Other,
                            heading_path: current_heading_path.clone(),
                            parent_heading_path: current_heading_path,
                            start_byte: range.start,
                            text: String::new(),
                            has_display_math: false,
                            has_other_content: false,
                            heading_level: None,
                        });
                    }
                    _ => {}
                }
            }
            Event::End(tag_end) => {
                let matches_top = block_stack.last().is_some_and(|top| {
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
                    if matches!(tag_end, TagEnd::TableCell | TagEnd::TableRow | TagEnd::TableHead) {
                        if let Some(top) = block_stack.last_mut() {
                            if !top.text.ends_with(' ') {
                                top.text.push(' ');
                            }
                        }
                    }
                    continue;
                }

                let Some(mut active) = block_stack.pop() else {
                    continue;
                };
                if active.kind == MarkdownBlockKind::Paragraph
                    && active.has_display_math
                    && !active.has_other_content
                {
                    active.kind = MarkdownBlockKind::MathBlock;
                }

                if let Some(level) = active.heading_level {
                    let lvl_num = heading_level_num(level);
                    while heading_stack
                        .last()
                        .is_some_and(|(existing_lvl, _)| *existing_lvl >= lvl_num)
                    {
                        heading_stack.pop();
                    }
                    let title = active.text.trim().to_string();
                    heading_stack.push((lvl_num, title));
                    active.heading_path =
                        heading_stack.iter().map(|(_, t)| t.clone()).collect();
                }

                let end_byte = range.end.saturating_sub(1).max(active.start_byte);
                let line_span = bytes_to_line_span(text, &lines, active.start_byte, end_byte, true)
                    .unwrap_or_else(|| LineSpan::new(1, 1));
                blocks.push(ParsedMarkdownBlock {
                    kind: active.kind,
                    heading_path: active.heading_path,
                    parent_heading_path: active.parent_heading_path,
                    ordinal: 0,
                    lines: LineSpan::new(line_span.start_line, line_span.end_line),
                    start_byte: active.start_byte,
                    end_byte: range.end,
                    plain_text: active.text.trim().to_string(),
                    raw_slice: text[range.start..range.end].trim().to_string(),
                });
            }
            Event::Text(t) | Event::Code(t) | Event::InlineMath(t) | Event::Html(t) | Event::InlineHtml(t) => {
                for active in &mut block_stack {
                    active.text.push_str(&t);
                    if !t.trim().is_empty() {
                        active.has_other_content = true;
                    }
                }
            }
            Event::DisplayMath(m) => {
                if block_stack.is_empty() {
                    let heading_path: Vec<String> =
                        heading_stack.iter().map(|(_, title)| title.clone()).collect();
                    let end_byte = range.end.saturating_sub(1).max(range.start);
                    let line_span = bytes_to_line_span(text, &lines, range.start, end_byte, true)
                        .unwrap_or_else(|| LineSpan::new(1, 1));
                    blocks.push(ParsedMarkdownBlock {
                        kind: MarkdownBlockKind::MathBlock,
                        heading_path: heading_path.clone(),
                        parent_heading_path: heading_path,
                        ordinal: 0,
                        lines: LineSpan::new(line_span.start_line, line_span.end_line),
                        start_byte: range.start,
                        end_byte: range.end,
                        plain_text: m.trim().to_string(),
                        raw_slice: text[range.start..range.end].trim().to_string(),
                    });
                } else {
                    for active in &mut block_stack {
                        active.text.push_str(&m);
                        active.has_display_math = true;
                    }
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                for active in &mut block_stack {
                    if !active.text.ends_with('\n') && !active.text.ends_with(' ') {
                        active.text.push('\n');
                    }
                }
            }
            Event::Rule => {
                let heading_path: Vec<String> =
                    heading_stack.iter().map(|(_, title)| title.clone()).collect();
                let end_byte = range.end.saturating_sub(1).max(range.start);
                let line_span = bytes_to_line_span(text, &lines, range.start, end_byte, true)
                    .unwrap_or_else(|| LineSpan::new(1, 1));
                blocks.push(ParsedMarkdownBlock {
                    kind: MarkdownBlockKind::ThematicBreak,
                    heading_path: heading_path.clone(),
                    parent_heading_path: heading_path,
                    ordinal: 0,
                    lines: LineSpan::new(line_span.start_line, line_span.end_line),
                    start_byte: range.start,
                    end_byte: range.end,
                    plain_text: text[range.start..range.end].trim().to_string(),
                    raw_slice: text[range.start..range.end].trim().to_string(),
                });
            }
            _ => {}
        }
    }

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

// ============================================================================
// DiffRange re-anchoring (`Exact | Shifted | ModifiedInPlace | CommittedInHead | Reverted`)
// ============================================================================

fn reanchor_git_diff(
    workspace_root: &Path,
    target: &ArtifactTarget,
    selector: &AnchorSelector,
    git: &CliGitProvider,
) -> AnchorResolution {
    let ArtifactTarget::GitDiffEntry {
        new_path,
        old_path,
        change_kind,
        basis,
        media_type,
        ..
    } = target
    else {
        return detached("expected GitDiffEntry target");
    };

    if matches!(basis, DiffBasis::CommitRange { .. }) {
        return AnchorResolution::exact(selector.clone());
    }

    let AnchorSelector::DiffRange {
        side,
        old_lines,
        new_lines,
        hunk_header,
        quote,
    } = selector
    else {
        // Non-DiffRange (e.g. WholeArtifact or SpatialRegion) on a working/staged diff entry.
        return match git.read_diff(workspace_root, target) {
            Ok(feedback_domain::ArtifactContent::Diff { hunks, raw_patch, .. })
                if !hunks.is_empty() || raw_patch.is_some() =>
            {
                AnchorResolution::exact(selector.clone())
            }
            _ => check_committed_or_reverted_whole_entry(workspace_root, new_path, basis, *change_kind, git),
        };
    };

    let cur_head = git.head_oid(workspace_root);
    let (active_basis, orig_head_opt) = match basis {
        DiffBasis::WorkingTreeVsIndex => (DiffBasis::WorkingTreeVsIndex, None),
        DiffBasis::WorkingTreeVsHead { head_oid } => (
            DiffBasis::WorkingTreeVsHead {
                head_oid: cur_head.clone().unwrap_or_else(|| head_oid.clone()),
            },
            Some(head_oid.as_str()),
        ),
        DiffBasis::StagedVsHead { head_oid } => (
            DiffBasis::StagedVsHead {
                head_oid: cur_head.clone().unwrap_or_else(|| head_oid.clone()),
            },
            Some(head_oid.as_str()),
        ),
        DiffBasis::CommitRange { .. } => unreachable!(),
    };

    let active_target = ArtifactTarget::GitDiffEntry {
        new_path: new_path.clone(),
        old_path: old_path.clone(),
        change_kind: *change_kind,
        basis: active_basis.clone(),
        media_type: *media_type,
        old_blob_oid: None,
        new_blob_oid: None,
        new_sha256: None,
    };

    let mut active_diff_present = false;
    if let Ok(feedback_domain::ArtifactContent::Diff { hunks, .. }) =
        git.read_diff(workspace_root, &active_target)
    {
        if !hunks.is_empty() {
            active_diff_present = true;
            if let Some(res) = match_diff_hunks(
                &hunks,
                *side,
                *old_lines,
                *new_lines,
                hunk_header.as_deref(),
                quote,
            ) {
                return res;
            }
        }
    }

    // Not matched verbatim inside active diff hunks.
    // If active diff still exists for the file, check working tree bookends for ModifiedInPlace;
    // if active diff is empty, classify CommittedInHead vs staged vs Reverted.
    let head_advanced = orig_head_opt.is_none_or(|orig| cur_head.as_deref() != Some(orig));
    let head_text = cur_head
        .as_deref()
        .and_then(|h| git.show_file_at_rev(workspace_root, h, new_path))
        .and_then(|bytes| String::from_utf8(bytes).ok());
    let work_text = resolve_jailed_path(workspace_root, new_path)
        .ok()
        .and_then(|abs| fs::read_to_string(abs).ok());
    let index_text = git
        .show_file_in_index(workspace_root, new_path)
        .and_then(|bytes| String::from_utf8(bytes).ok());

    match side {
        DiffSide::New | DiffSide::Context | DiffSide::Hunk => {
            if active_diff_present {
                if let Some(wt) = &work_text {
                    let hint_line = new_lines
                        .or(*old_lines)
                        .map(|l| l.start_line)
                        .unwrap_or(1);
                    let wt_lines = line_byte_ranges(wt);
                    if detect_bookend_span(wt, &wt_lines, quote, hint_line, true).is_some() {
                        return AnchorResolution {
                            status: AnchorDriftStatus::ModifiedInPlace,
                            confidence: SourceConfidence::High,
                            resolved_selector: Some(selector.clone()),
                            note: Some("diff lines were edited in place in working tree".to_string()),
                        };
                    }
                }
            }

            if head_advanced {
                if let (Some(head_oid), Some(ht)) = (&cur_head, &head_text) {
                    if quote.exact.is_empty() || contains_normalized(ht, &quote.exact) {
                        return AnchorResolution {
                            status: AnchorDriftStatus::CommittedInHead {
                                head_oid: head_oid.clone(),
                            },
                            confidence: SourceConfidence::Deterministic,
                            resolved_selector: None,
                            note: Some(format!("diff lines were committed in HEAD {head_oid}")),
                        };
                    }
                }
            }

            // For `WorkingTreeVsIndex`, staging via `git add` removes the diff from `git diff`
            // while keeping the change in the index prior to commit.
            if matches!(basis, DiffBasis::WorkingTreeVsIndex) {
                if let Some(it) = &index_text {
                    let index_differs_from_head = head_text.as_deref() != Some(it.as_str());
                    if index_differs_from_head
                        && !quote.exact.is_empty()
                        && contains_normalized(it, &quote.exact)
                    {
                        return AnchorResolution {
                            status: AnchorDriftStatus::ModifiedInPlace,
                            confidence: SourceConfidence::High,
                            resolved_selector: Some(selector.clone()),
                            note: Some("diff lines are staged in the Git index".to_string()),
                        };
                    }
                }
            }

            AnchorResolution {
                status: AnchorDriftStatus::Reverted,
                confidence: SourceConfidence::High,
                resolved_selector: None,
                note: Some("diff change is no longer present and was reverted".to_string()),
            }
        }
        DiffSide::Old => {
            if head_advanced {
                if let Some(head_oid) = &cur_head {
                    let still_in_head = head_text
                        .as_deref()
                        .is_some_and(|ht| !quote.exact.is_empty() && contains_normalized(ht, &quote.exact));
                    let still_in_work = work_text
                        .as_deref()
                        .is_some_and(|wt| !quote.exact.is_empty() && contains_normalized(wt, &quote.exact));
                    if !still_in_head && !still_in_work {
                        return AnchorResolution {
                            status: AnchorDriftStatus::CommittedInHead {
                                head_oid: head_oid.clone(),
                            },
                            confidence: SourceConfidence::Deterministic,
                            resolved_selector: None,
                            note: Some(format!("deleted lines were committed in HEAD {head_oid}")),
                        };
                    }
                }
            }

            AnchorResolution {
                status: AnchorDriftStatus::Reverted,
                confidence: SourceConfidence::High,
                resolved_selector: None,
                note: Some("deleted diff lines were restored / reverted".to_string()),
            }
        }
    }
}

fn check_committed_or_reverted_whole_entry(
    workspace_root: &Path,
    new_path: &SafeRelativePath,
    basis: &DiffBasis,
    change_kind: DiffChangeKind,
    git: &CliGitProvider,
) -> AnchorResolution {
    let cur_head = git.head_oid(workspace_root);
    let head_advanced = match basis {
        DiffBasis::WorkingTreeVsHead { head_oid } | DiffBasis::StagedVsHead { head_oid } => {
            cur_head.as_deref() != Some(head_oid.as_str())
        }
        DiffBasis::WorkingTreeVsIndex => true,
        DiffBasis::CommitRange { .. } => false,
    };

    if head_advanced {
        if let Some(head_oid) = cur_head {
            let in_head = git
                .show_file_at_rev(workspace_root, &head_oid, new_path)
                .is_some();
            let committed = match change_kind {
                DiffChangeKind::Deleted => !in_head,
                _ => in_head,
            };
            if committed {
                return AnchorResolution {
                    status: AnchorDriftStatus::CommittedInHead {
                        head_oid: head_oid.clone(),
                    },
                    confidence: SourceConfidence::Deterministic,
                    resolved_selector: None,
                    note: Some(format!("diff entry was committed in HEAD {head_oid}")),
                };
            }
        }
    }

    AnchorResolution {
        status: AnchorDriftStatus::Reverted,
        confidence: SourceConfidence::High,
        resolved_selector: None,
        note: Some("diff entry is no longer present".to_string()),
    }
}

fn match_diff_hunks(
    hunks: &[DiffHunk],
    side: DiffSide,
    orig_old: Option<LineSpan>,
    orig_new: Option<LineSpan>,
    _orig_hunk_header: Option<&str>,
    quote: &TextQuote,
) -> Option<AnchorResolution> {
    // 1) Check exact line numbers on the active side.
    if let Some(exact_res) = check_exact_diff_lines(hunks, side, orig_old, orig_new, quote) {
        return Some(exact_res);
    }

    if quote.exact.is_empty() {
        return None;
    }

    // 2) Search shifted sequences of matching-side lines across all hunks.
    let norm_needle = normalize_crlf(&quote.exact);
    let needle_lines: Vec<&str> = norm_needle.split('\n').collect();
    let mut matches: Vec<(f64, AnchorSelector)> = Vec::new();

    for hunk in hunks {
        let side_lines: Vec<(Option<u32>, Option<u32>, &str)> = hunk
            .lines
            .iter()
            .filter_map(|line| match (side, line.kind) {
                (DiffSide::New, DiffLineKind::Added | DiffLineKind::Context) => {
                    Some((line.old_line, line.new_line, line.content.as_str()))
                }
                (DiffSide::Old, DiffLineKind::Deleted | DiffLineKind::Context) => {
                    Some((line.old_line, line.new_line, line.content.as_str()))
                }
                (DiffSide::Context, DiffLineKind::Context) => {
                    Some((line.old_line, line.new_line, line.content.as_str()))
                }
                (DiffSide::Hunk, DiffLineKind::Added | DiffLineKind::Deleted | DiffLineKind::Context) => {
                    Some((line.old_line, line.new_line, line.content.as_str()))
                }
                _ => None,
            })
            .collect();

        if side_lines.len() < needle_lines.len() {
            continue;
        }

        for start in 0..=(side_lines.len() - needle_lines.len()) {
            let window = &side_lines[start..start + needle_lines.len()];
            let joined = window
                .iter()
                .map(|(_, _, c)| *c)
                .collect::<Vec<_>>()
                .join("\n");
            let single_line_inline = needle_lines.len() == 1 && joined.contains(&norm_needle);
            if joined != norm_needle && !single_line_inline {
                continue;
            }

            let old_span = compute_side_span(window.iter().filter_map(|(o, _, _)| *o));
            let new_span = compute_side_span(window.iter().filter_map(|(_, n, _)| *n));

            let valid_selector = match side {
                DiffSide::Old => old_span.map(|old| AnchorSelector::DiffRange {
                    side,
                    old_lines: Some(old),
                    new_lines: None,
                    hunk_header: Some(hunk.header.clone()),
                    quote: quote.clone(),
                }),
                DiffSide::New => new_span.map(|new| AnchorSelector::DiffRange {
                    side,
                    old_lines: None,
                    new_lines: Some(new),
                    hunk_header: Some(hunk.header.clone()),
                    quote: quote.clone(),
                }),
                DiffSide::Context => match (old_span, new_span) {
                    (Some(old), Some(new)) => Some(AnchorSelector::DiffRange {
                        side,
                        old_lines: Some(old),
                        new_lines: Some(new),
                        hunk_header: Some(hunk.header.clone()),
                        quote: quote.clone(),
                    }),
                    _ => None,
                },
                DiffSide::Hunk => Some(AnchorSelector::DiffRange {
                    side,
                    old_lines: old_span,
                    new_lines: new_span,
                    hunk_header: Some(hunk.header.clone()),
                    quote: quote.clone(),
                }),
            };

            if let Some(sel) = valid_selector {
                let line_delta = match side {
                    DiffSide::Old => old_span
                        .zip(orig_old)
                        .map_or(0, |(a, b)| a.start_line.abs_diff(b.start_line)),
                    _ => new_span
                        .zip(orig_new)
                        .map_or(0, |(a, b)| a.start_line.abs_diff(b.start_line)),
                } as f64;
                let score = 0.90 + 0.10 / (1.0 + line_delta / 50.0);
                matches.push((score, sel));
            }
        }
    }

    if !matches.is_empty() {
        matches.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        let (_, best_sel) = matches.remove(0);
        return Some(AnchorResolution {
            status: AnchorDriftStatus::Shifted,
            confidence: SourceConfidence::High,
            resolved_selector: Some(best_sel),
            note: None,
        });
    }

    // 3) Check in-place modification within active diff hunk lines using prefix/suffix bookends.
    let hunk_text: String = hunks
        .iter()
        .flat_map(|h| h.lines.iter().map(|l| l.content.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    let hunk_lines = line_byte_ranges(&hunk_text);
    if detect_bookend_span(&hunk_text, &hunk_lines, quote, 1, true).is_some() {
        return Some(AnchorResolution {
            status: AnchorDriftStatus::ModifiedInPlace,
            confidence: SourceConfidence::High,
            resolved_selector: Some(AnchorSelector::DiffRange {
                side,
                old_lines: orig_old,
                new_lines: orig_new,
                hunk_header: hunks.first().map(|h| h.header.clone()),
                quote: quote.clone(),
            }),
            note: Some("diff lines were modified in place within active hunk".to_string()),
        });
    }

    None
}

fn check_exact_diff_lines(
    hunks: &[DiffHunk],
    side: DiffSide,
    orig_old: Option<LineSpan>,
    orig_new: Option<LineSpan>,
    quote: &TextQuote,
) -> Option<AnchorResolution> {
    let norm_quote = normalize_crlf(&quote.exact);
    for hunk in hunks {
        let extracted = match side {
            DiffSide::New => {
                let span = orig_new?;
                collect_lines_in_span(hunk, true, span)
            }
            DiffSide::Old => {
                let span = orig_old?;
                collect_lines_in_span(hunk, false, span)
            }
            DiffSide::Context => {
                let span = orig_new.or(orig_old)?;
                collect_lines_in_span(hunk, orig_new.is_some(), span)
            }
            DiffSide::Hunk => {
                if let Some(span) = orig_new {
                    collect_lines_in_span(hunk, true, span)
                } else if let Some(span) = orig_old {
                    collect_lines_in_span(hunk, false, span)
                } else {
                    None
                }
            }
        };

        if let Some(joined) = extracted {
            if norm_quote.is_empty() || joined == norm_quote || joined.contains(&norm_quote) {
                return Some(AnchorResolution::exact(AnchorSelector::DiffRange {
                    side,
                    old_lines: orig_old,
                    new_lines: orig_new,
                    hunk_header: Some(hunk.header.clone()),
                    quote: quote.clone(),
                }));
            }
        }
    }
    None
}

fn collect_lines_in_span(hunk: &DiffHunk, use_new: bool, span: LineSpan) -> Option<String> {
    let mut matched = Vec::new();
    for line in &hunk.lines {
        let num = if use_new {
            line.new_line
        } else {
            line.old_line
        };
        if let Some(n) = num {
            if n >= span.start_line && n <= span.end_line {
                matched.push(line.content.as_str());
            }
        }
    }
    let expected_len = (span.end_line - span.start_line + 1) as usize;
    if matched.len() == expected_len {
        Some(matched.join("\n"))
    } else {
        None
    }
}

fn compute_side_span<I: Iterator<Item = u32>>(iter: I) -> Option<LineSpan> {
    let mut min_line: Option<u32> = None;
    let mut max_line: Option<u32> = None;
    for line in iter {
        min_line = Some(min_line.map_or(line, |m| m.min(line)));
        max_line = Some(max_line.map_or(line, |m| m.max(line)));
    }
    Some(LineSpan::new(min_line?, max_line?))
}

// ============================================================================
// PdfText & SpatialRegion re-anchoring (`lopdf` + NFKC/dehyphenation)
// ============================================================================

fn extract_pdf_pages_normalized(bytes: &[u8]) -> Result<Vec<(u32, String)>, String> {
    let doc = lopdf::Document::load_mem(bytes).map_err(|err| err.to_string())?;
    let pages = doc.get_pages();
    let mut extracted = Vec::with_capacity(pages.len());

    for page_num in pages.keys().copied() {
        let chunks = doc.extract_text_chunks(&[page_num]);
        let mut raw_page = String::new();
        for chunk in chunks.into_iter().flatten() {
            raw_page.push_str(&chunk);
            if !raw_page.ends_with('\n') {
                raw_page.push('\n');
            }
        }
        extracted.push((page_num, normalize_pdf_text(&raw_page)));
    }

    Ok(extracted)
}

fn reanchor_pdf_text(
    bytes: &[u8],
    segments: &[PdfPageHighlight],
    quote: &TextQuote,
    outline_path: &[String],
) -> AnchorResolution {
    let pages = match extract_pdf_pages_normalized(bytes) {
        Ok(pages) if !pages.is_empty() => pages,
        Ok(_) => return detached("PDF document contains no pages"),
        Err(err) => return detached(format!("failed to parse PDF for re-anchoring: {err}")),
    };

    let norm_exact = normalize_pdf_text(&quote.exact);
    if norm_exact.is_empty() {
        return detached("PdfText selector has empty normalized quote");
    }

    let orig_page = segments.first().map_or(1, |s| s.page);
    let norm_prefix = normalize_pdf_text(&quote.prefix);
    let norm_suffix = normalize_pdf_text(&quote.suffix);

    let mut matches: Vec<(f64, u32)> = Vec::new();
    for (page_num, page_text) in &pages {
        let mut search_from = 0;
        while let Some(rel) = page_text[search_from..].find(&norm_exact) {
            let start = search_from + rel;
            let end = start + norm_exact.len();
            let score = score_pdf_occurrence(
                page_text,
                start,
                end,
                *page_num,
                orig_page,
                &norm_prefix,
                &norm_suffix,
            );
            matches.push((score, *page_num));
            let step = page_text[start..]
                .chars()
                .next()
                .map_or(1, char::len_utf8);
            search_from = start + step;
        }
    }

    if matches.is_empty() {
        return detached("anchored PDF quote could not be found after recompilation");
    }

    let total_matches = matches.len();
    matches.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.abs_diff(orig_page).cmp(&b.1.abs_diff(orig_page)))
    });

    let (best_score, best_page) = matches[0];
    if total_matches > 1 && best_score < MIN_SHIFT_SCORE && norm_prefix.is_empty() && norm_suffix.is_empty() {
        let distinct_pages: std::collections::BTreeSet<u32> =
            matches.iter().map(|(_, p)| *p).collect();
        if distinct_pages.len() > 1 {
            return AnchorResolution {
                status: AnchorDriftStatus::Ambiguous,
                confidence: SourceConfidence::Heuristic,
                resolved_selector: None,
                note: Some(format!(
                    "quote matched on {} different PDF pages without context",
                    distinct_pages.len()
                )),
            };
        }
    }

    let first_rect = segments.first().and_then(|s| s.rects.first());
    let located = locate_pdf_quote(bytes, best_page, quote, first_rect.map_or(0.0, |r| r.y));
    let page_delta = best_page as i64 - orig_page as i64;
    let moved_on_page = match (first_rect, located.as_ref().and_then(|l| l.rects.first())) {
        (Some(old), Some(new)) => !still_under_highlight(old, new),
        _ => false,
    };
    if page_delta == 0 && !moved_on_page {
        return AnchorResolution::exact(AnchorSelector::PdfText {
            segments: segments.to_vec(),
            quote: quote.clone(),
            outline_path: outline_path.to_vec(),
        });
    }

    let shifted_segments = match located {
        Some(highlight) => vec![highlight],
        // Only the quote's page is known, not where on it the quote is.
        None => segments
            .iter()
            .map(|seg| PdfPageHighlight {
                page: (seg.page as i64 + page_delta).max(1) as u32,
                viewport: seg.viewport,
                rects: seg.rects.clone(),
            })
            .collect(),
    };
    let note = if page_delta == 0 {
        format!("PDF quote moved within page {best_page}")
    } else {
        format!("PDF quote shifted from page {orig_page} to page {best_page}")
    };

    AnchorResolution {
        status: AnchorDriftStatus::Shifted,
        confidence: SourceConfidence::High,
        resolved_selector: Some(AnchorSelector::PdfText {
            segments: shifted_segments,
            quote: quote.clone(),
            outline_path: outline_path.to_vec(),
        }),
        note: Some(note),
    }
}

/// Whether text located at `new` still lies under the stored highlight `old`: its line's middle
/// is within the highlight's height and the two overlap horizontally. Located widths are
/// estimates, so this tolerates small differences.
fn still_under_highlight(old: &NormRect, new: &NormRect) -> bool {
    let middle = new.y + new.h / 2.0;
    (old.y..=old.y + old.h).contains(&middle) && new.x < old.x + old.w && old.x < new.x + new.w
}

fn score_pdf_occurrence(
    page_text: &str,
    start: usize,
    end: usize,
    page: u32,
    orig_page: u32,
    norm_prefix: &str,
    norm_suffix: &str,
) -> f64 {
    let page_delta = page.abs_diff(orig_page) as f64;
    let proximity = 1.0 / (1.0 + page_delta);

    let p_sim = if norm_prefix.is_empty() {
        None
    } else {
        let actual = tail_chars(&page_text[..start], norm_prefix.chars().count().max(DEFAULT_QUOTE_CONTEXT_CHARS));
        let denom = norm_prefix.chars().count().max(1) as f64;
        Some(common_suffix_chars(norm_prefix, actual) as f64 / denom)
    };

    let s_sim = if norm_suffix.is_empty() {
        None
    } else {
        let actual = head_chars(&page_text[end..], norm_suffix.chars().count().max(DEFAULT_QUOTE_CONTEXT_CHARS));
        let denom = norm_suffix.chars().count().max(1) as f64;
        Some(common_prefix_chars(norm_suffix, actual) as f64 / denom)
    };

    match (p_sim, s_sim) {
        (Some(p), Some(s)) => 0.45 * p + 0.45 * s + 0.10 * proximity,
        (Some(p), None) => 0.90 * p + 0.10 * proximity,
        (None, Some(s)) => 0.90 * s + 0.10 * proximity,
        (None, None) => 0.50 + 0.50 * proximity,
    }
}

#[allow(clippy::too_many_arguments)]
fn reanchor_spatial_workspace(
    bytes: &[u8],
    had_sha256: bool,
    page: Option<u32>,
    diff_side: Option<DiffSide>,
    geometry: feedback_domain::Geometry2D,
    viewport: feedback_domain::ViewportInfo,
    snapshot: Option<feedback_domain::BlobRef>,
    context_snapshot: Option<feedback_domain::BlobRef>,
    nearby_text: Option<&str>,
    outline_path: &[String],
) -> AnchorResolution {
    if let (Some(orig_page), Some(nearby)) = (page, nearby_text) {
        let norm_nearby = normalize_pdf_text(nearby);
        if !norm_nearby.is_empty() {
            if let Ok(pages) = extract_pdf_pages_normalized(bytes) {
                let mut found_pages: Vec<u32> = pages
                    .iter()
                    .filter_map(|(p, txt)| txt.contains(&norm_nearby).then_some(*p))
                    .collect();
                found_pages.sort_by_key(|p| p.abs_diff(orig_page));
                if let Some(&new_page) = found_pages.first() {
                    if new_page != orig_page {
                        return AnchorResolution {
                            status: AnchorDriftStatus::Shifted,
                            confidence: SourceConfidence::High,
                            resolved_selector: Some(AnchorSelector::SpatialRegion {
                                page: Some(new_page),
                                diff_side,
                                geometry,
                                viewport,
                                snapshot,
                                context_snapshot,
                                nearby_text: Some(nearby.to_string()),
                                outline_path: outline_path.to_vec(),
                            }),
                            note: Some(format!(
                                "spatial region shifted from page {orig_page} to page {new_page}"
                            )),
                        };
                    }
                }
            }
        }
    }

    let selector = AnchorSelector::SpatialRegion {
        page,
        diff_side,
        geometry,
        viewport,
        snapshot,
        context_snapshot,
        nearby_text: nearby_text.map(str::to_string),
        outline_path: outline_path.to_vec(),
    };

    if had_sha256 {
        AnchorResolution {
            status: AnchorDriftStatus::ModifiedInPlace,
            confidence: SourceConfidence::Heuristic,
            resolved_selector: Some(selector),
            note: Some("artifact digest changed since comment was created".to_string()),
        }
    } else {
        AnchorResolution::exact(selector)
    }
}

// ============================================================================
// Shared text & coordinate helpers
// ============================================================================

fn detached(note: impl Into<String>) -> AnchorResolution {
    AnchorResolution {
        status: AnchorDriftStatus::Detached,
        confidence: SourceConfidence::Deterministic,
        resolved_selector: None,
        note: Some(note.into()),
    }
}

fn contains_normalized(haystack: &str, needle: &str) -> bool {
    !find_exact_occurrences(haystack, needle).is_empty()
}

fn normalize_crlf(s: &str) -> String {
    if s.contains('\r') {
        s.replace("\r\n", "\n")
    } else {
        s.to_owned()
    }
}

fn normalize_ws_and_crlf(s: &str) -> String {
    collapse_whitespace(&normalize_crlf(s))
}

fn tail_chars(s: &str, count: usize) -> &str {
    if count == 0 || s.is_empty() {
        return "";
    }
    let start = s
        .char_indices()
        .rev()
        .take(count)
        .last()
        .map_or(0, |(idx, _)| idx);
    &s[start..]
}

fn head_chars(s: &str, count: usize) -> &str {
    if count == 0 || s.is_empty() {
        return "";
    }
    let end = s
        .char_indices()
        .nth(count)
        .map_or(s.len(), |(idx, _)| idx);
    &s[..end]
}

fn common_prefix_chars(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(ca, cb)| ca == cb).count()
}

fn common_suffix_chars(a: &str, b: &str) -> usize {
    a.chars()
        .rev()
        .zip(b.chars().rev())
        .take_while(|(ca, cb)| ca == cb)
        .count()
}

fn line_byte_ranges(source: &str) -> Vec<(usize, usize)> {
    let mut lines = Vec::new();
    let bytes = source.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() {
        match bytes[pos..].iter().position(|&b| b == b'\n') {
            Some(rel_nl) => {
                let nl = pos + rel_nl;
                let content_end = if nl > pos && bytes[nl - 1] == b'\r' {
                    nl - 1
                } else {
                    nl
                };
                lines.push((pos, content_end));
                pos = nl + 1;
            }
            None => {
                lines.push((pos, bytes.len()));
                pos = bytes.len();
            }
        }
    }
    lines
}

fn locate_line(lines: &[(usize, usize)], byte_idx: usize) -> Option<usize> {
    let idx = lines.partition_point(|&(start, _)| start <= byte_idx);
    idx.checked_sub(1)
}

fn bytes_to_line_span(
    text: &str,
    lines: &[(usize, usize)],
    start_byte: usize,
    end_byte: usize,
    prefer_whole_lines: bool,
) -> Option<LineSpan> {
    let start_idx = locate_line(lines, start_byte)?;
    let end_idx = locate_line(lines, end_byte)?;

    let (s_start, s_end) = lines[start_idx];
    let (e_start, e_end) = lines[end_idx];

    let clamped_start = start_byte.clamp(s_start, s_end);
    let clamped_end = end_byte.clamp(e_start, e_end);

    if prefer_whole_lines && clamped_start == s_start && clamped_end == e_end {
        return Some(LineSpan::new((start_idx + 1) as u32, (end_idx + 1) as u32));
    }

    let start_col = utf8_byte_to_utf16_col(&text[s_start..s_end], clamped_start - s_start).ok()?;
    let end_col = utf8_byte_to_utf16_col(&text[e_start..e_end], clamped_end - e_start).ok()?;

    Some(LineSpan::with_cols(
        (start_idx + 1) as u32,
        Some(start_col),
        (end_idx + 1) as u32,
        Some(end_col),
    ))
}
