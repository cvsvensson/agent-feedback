use std::collections::HashMap;
use std::fs;
use std::path::Path;

use feedback_domain::{
    extract_text_quote, utf8_byte_to_utf16_col, AnchorDriftStatus, AnchorResolution,
    AnchorSelector, ArtifactTarget, FeedbackItem, LineSpan, Sha256Hex, SourceConfidence,
};

use crate::paths::resolve_jailed_path;

/// Cached workspace file bytes/digest used during batch `list_feedback` resolution.
#[derive(Debug, Clone)]
pub struct CachedArtifactFile {
    pub bytes: Vec<u8>,
    pub sha256: Sha256Hex,
}

/// Extensible hook for live ephemeral drift detection & re-anchoring (`DESIGN.md §4.4`).
///
/// [`feedback_git::GitAnchorReconciler`] is installed by default in [`crate::FeedbackService`].
pub trait AnchorReconciler: Send + Sync {
    fn resolve(
        &self,
        canonical_workspace_root: &Path,
        item: &FeedbackItem,
        file_cache: &mut HashMap<String, Option<CachedArtifactFile>>,
    ) -> Option<AnchorResolution>;
}

impl AnchorReconciler for feedback_git::GitAnchorReconciler {
    fn resolve(
        &self,
        canonical_workspace_root: &Path,
        item: &FeedbackItem,
        file_cache: &mut HashMap<String, Option<CachedArtifactFile>>,
    ) -> Option<AnchorResolution> {
        let mut git_cache: HashMap<String, Option<feedback_git::CachedArtifactBytes>> =
            HashMap::new();
        if let ArtifactTarget::WorkspaceFile { path, .. } = &item.anchor.target {
            let cached = load_cached_file(canonical_workspace_root, path, file_cache);
            git_cache.insert(
                path.as_str().to_string(),
                cached.map(|f| feedback_git::CachedArtifactBytes {
                    bytes: f.bytes.clone(),
                    sha256: f.sha256.clone(),
                }),
            );
        }
        Some(Self::resolve(
            self,
            canonical_workspace_root,
            item,
            &mut git_cache,
        ))
    }
}

/// Baseline Wave 1 drift checker for `WorkspaceFile` (`TextRange`, `MarkdownBlock`, `WholeArtifact`, etc.).
#[derive(Debug, Default, Clone, Copy)]
pub struct BaselineAnchorReconciler;

impl AnchorReconciler for BaselineAnchorReconciler {
    fn resolve(
        &self,
        canonical_workspace_root: &Path,
        item: &FeedbackItem,
        file_cache: &mut HashMap<String, Option<CachedArtifactFile>>,
    ) -> Option<AnchorResolution> {
        match &item.anchor.target {
            ArtifactTarget::ExternalArtifact { .. } => {
                Some(AnchorResolution::exact(item.anchor.selector.clone()))
            }
            ArtifactTarget::GitDiffEntry { .. } => None,
            ArtifactTarget::WorkspaceFile { path, sha256, .. } => {
                let cached = load_cached_file(canonical_workspace_root, path, file_cache);
                let Some(file) = cached else {
                    return Some(AnchorResolution {
                        status: AnchorDriftStatus::Detached,
                        confidence: SourceConfidence::Deterministic,
                        resolved_selector: None,
                        note: Some(format!("workspace file `{path}` is missing or unreadable")),
                    });
                };

                if sha256.as_ref() == Some(&file.sha256) {
                    return Some(AnchorResolution::exact(item.anchor.selector.clone()));
                }

                match &item.anchor.selector {
                    AnchorSelector::WholeArtifact => {
                        Some(AnchorResolution::exact(AnchorSelector::WholeArtifact))
                    }
                    AnchorSelector::TextRange {
                        lines,
                        quote,
                        heading_or_symbol_path,
                    } => {
                        let Ok(text) = std::str::from_utf8(&file.bytes) else {
                            return Some(detached("workspace file is not valid UTF-8"));
                        };
                        resolve_textual_anchor(text, lines, &quote.exact, sha256.is_some(), |new_lines| {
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
                            return Some(detached("workspace markdown file is not valid UTF-8"));
                        };
                        if let Some(lines) = source_lines {
                            resolve_textual_anchor(text, lines, &quote.exact, sha256.is_some(), |new_lines| {
                                AnchorSelector::MarkdownBlock {
                                    heading_path: heading_path.clone(),
                                    block_kind: *block_kind,
                                    block_ordinal: *block_ordinal,
                                    quote: quote.clone(),
                                    source_lines: Some(new_lines),
                                }
                            })
                        } else if !quote.exact.is_empty() {
                            let hint_span = LineSpan::new(1, 1);
                            resolve_unique_quote_matches(text, &quote.exact, false, |new_lines| {
                                AnchorSelector::MarkdownBlock {
                                    heading_path: heading_path.clone(),
                                    block_kind: *block_kind,
                                    block_ordinal: *block_ordinal,
                                    quote: quote.clone(),
                                    source_lines: Some(new_lines),
                                }
                            })
                            .or_else(|| Some(detached("quote not found in markdown document")))
                            .map(|mut res| {
                                let _ = hint_span;
                                if matches!(res.status, AnchorDriftStatus::Exact) {
                                    res.status = AnchorDriftStatus::Shifted;
                                }
                                res
                            })
                        } else if sha256.is_some() {
                            Some(AnchorResolution {
                                status: AnchorDriftStatus::ModifiedInPlace,
                                confidence: SourceConfidence::Heuristic,
                                resolved_selector: Some(item.anchor.selector.clone()),
                                note: Some("file digest changed".to_string()),
                            })
                        } else {
                            Some(AnchorResolution::exact(item.anchor.selector.clone()))
                        }
                    }
                    AnchorSelector::PdfText { .. } | AnchorSelector::SpatialRegion { .. } => {
                        if sha256.is_some() {
                            Some(AnchorResolution {
                                status: AnchorDriftStatus::ModifiedInPlace,
                                confidence: SourceConfidence::Heuristic,
                                resolved_selector: Some(item.anchor.selector.clone()),
                                note: Some("artifact digest changed since comment was created".to_string()),
                            })
                        } else {
                            Some(AnchorResolution::exact(item.anchor.selector.clone()))
                        }
                    }
                    AnchorSelector::DiffRange { .. } => None,
                }
            }
        }
    }
}

/// Where `lines` of `baseline` are in `current`: found by their text, else the same line numbers
/// limited to the length of `current`.
pub(crate) fn relocate_lines(baseline: &str, current: &str, lines: LineSpan) -> LineSpan {
    let fallback = || {
        let last = u32::try_from(line_byte_ranges(current).len().max(1)).unwrap_or(u32::MAX);
        LineSpan::new(lines.start_line.min(last), lines.end_line.min(last))
    };
    let Ok(quote) = extract_text_quote(baseline, &lines, 0) else {
        return fallback();
    };
    resolve_textual_anchor(current, &lines, &quote.exact, true, |found| {
        AnchorSelector::TextRange {
            lines: found,
            quote: quote.clone(),
            heading_or_symbol_path: Vec::new(),
        }
    })
    .and_then(|res| res.resolved_selector)
    .and_then(|selector| selector.lines())
    .unwrap_or_else(fallback)
}

fn load_cached_file<'a>(
    canonical_workspace_root: &Path,
    path: &feedback_domain::SafeRelativePath,
    cache: &'a mut HashMap<String, Option<CachedArtifactFile>>,
) -> Option<&'a CachedArtifactFile> {
    let key = path.as_str().to_string();
    if !cache.contains_key(&key) {
        let loaded = resolve_jailed_path(canonical_workspace_root, path)
            .ok()
            .and_then(|abs| fs::read(abs).ok())
            .map(|bytes| CachedArtifactFile {
                sha256: Sha256Hex::hash_bytes(&bytes),
                bytes,
            });
        cache.insert(key.clone(), loaded);
    }
    cache.get(&key).and_then(|opt| opt.as_ref())
}

fn resolve_textual_anchor<F>(
    text: &str,
    orig_lines: &LineSpan,
    quote_exact: &str,
    had_sha256: bool,
    build_selector: F,
) -> Option<AnchorResolution>
where
    F: Fn(LineSpan) -> AnchorSelector,
{
    if let Ok(current) = extract_text_quote(text, orig_lines, 0) {
        if current.exact == quote_exact {
            return Some(AnchorResolution::exact(build_selector(*orig_lines)));
        }
    }

    if quote_exact.is_empty() {
        let line_count = line_byte_ranges(text).len();
        if (orig_lines.end_line as usize) <= line_count {
            return Some(AnchorResolution {
                status: if had_sha256 {
                    AnchorDriftStatus::ModifiedInPlace
                } else {
                    AnchorDriftStatus::Exact
                },
                confidence: SourceConfidence::Heuristic,
                resolved_selector: Some(build_selector(*orig_lines)),
                note: None,
            });
        }
        return Some(detached("anchored line span no longer exists"));
    }

    let whole_lines = orig_lines.start_col.is_none() && orig_lines.end_col.is_none();
    resolve_unique_quote_matches(text, quote_exact, whole_lines, build_selector)
}

fn resolve_unique_quote_matches<F>(
    text: &str,
    quote_exact: &str,
    whole_lines: bool,
    build_selector: F,
) -> Option<AnchorResolution>
where
    F: Fn(LineSpan) -> AnchorSelector,
{
    let matches = find_quote_spans(text, quote_exact, whole_lines);
    match matches.len() {
        0 => Some(detached("anchored quote was deleted or modified")),
        1 => Some(AnchorResolution {
            status: AnchorDriftStatus::Shifted,
            confidence: SourceConfidence::High,
            resolved_selector: Some(build_selector(matches[0])),
            note: None,
        }),
        count => Some(AnchorResolution {
            status: AnchorDriftStatus::Ambiguous,
            confidence: SourceConfidence::Heuristic,
            resolved_selector: None,
            note: Some(format!("{count} candidate matches found for quote")),
        }),
    }
}

fn detached(note: impl Into<String>) -> AnchorResolution {
    AnchorResolution {
        status: AnchorDriftStatus::Detached,
        confidence: SourceConfidence::Deterministic,
        resolved_selector: None,
        note: Some(note.into()),
    }
}

fn find_quote_spans(text: &str, quote_exact: &str, whole_lines: bool) -> Vec<LineSpan> {
    let lines = line_byte_ranges(text);
    if lines.is_empty() {
        return Vec::new();
    }

    if whole_lines {
        let normalized_quote = normalize_crlf(quote_exact);
        let quote_line_count = normalized_quote.split('\n').count();
        let mut spans = Vec::new();
        if quote_line_count <= lines.len() {
            for start_idx in 0..=(lines.len() - quote_line_count) {
                let end_idx = start_idx + quote_line_count - 1;
                let slice = &text[lines[start_idx].0..lines[end_idx].1];
                if slice == quote_exact || normalize_crlf(slice) == normalized_quote {
                    spans.push(LineSpan::new((start_idx + 1) as u32, (end_idx + 1) as u32));
                }
            }
        }
        return spans;
    }

    let mut spans = Vec::new();
    let mut search_from = 0;
    while let Some(rel_idx) = text[search_from..].find(quote_exact) {
        let start_byte = search_from + rel_idx;
        let end_byte = start_byte + quote_exact.len();
        if let Some(span) = bytes_to_line_span(text, &lines, start_byte, end_byte) {
            spans.push(span);
        }
        // Advance by at least one char to find overlapping occurrences cleanly.
        let step = text[start_byte..]
            .chars()
            .next()
            .map_or(1, char::len_utf8);
        search_from = start_byte + step;
    }
    spans
}

fn bytes_to_line_span(
    text: &str,
    lines: &[(usize, usize)],
    start_byte: usize,
    end_byte: usize,
) -> Option<LineSpan> {
    let start_idx = locate_line(lines, start_byte)?;
    let end_idx = locate_line(lines, end_byte)?;

    let (s_start, s_end) = lines[start_idx];
    let s_rel = start_byte.clamp(s_start, s_end) - s_start;
    let start_col = utf8_byte_to_utf16_col(&text[s_start..s_end], s_rel).ok()?;

    let (e_start, e_end) = lines[end_idx];
    let e_rel = end_byte.clamp(e_start, e_end) - e_start;
    let end_col = utf8_byte_to_utf16_col(&text[e_start..e_end], e_rel).ok()?;

    Some(LineSpan::with_cols(
        (start_idx + 1) as u32,
        Some(start_col),
        (end_idx + 1) as u32,
        Some(end_col),
    ))
}

fn locate_line(lines: &[(usize, usize)], byte_idx: usize) -> Option<usize> {
    let idx = lines.partition_point(|&(start, _)| start <= byte_idx);
    idx.checked_sub(1)
}

fn normalize_crlf(s: &str) -> String {
    if s.contains('\r') {
        s.replace("\r\n", "\n")
    } else {
        s.to_owned()
    }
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
