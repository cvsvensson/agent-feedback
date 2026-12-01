use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, LineSpan, SafeRelativePath, SourceConfidence, SourceHint,
};

use crate::error::ResolverError;
use crate::pipeline::SourceResolver;
use crate::util::{
    bytes_to_line_span, canonicalize_workspace_root, jail_external_or_rel_path, line_byte_ranges,
    normalize_char_stream, normalize_text, score_affix_context, MAX_RESOLVER_FILES,
};

const SOURCE_EXTENSIONS: &[&str] = &["tex", "typ", "md", "qmd", "rst"];
const SKIP_DIRS: &[&str] = &[".git", "target", "node_modules"];
const MAX_SOURCE_BYTES: u64 = 2 * 1024 * 1024;
/// Shorter quotes, such as a numbered heading, turn up in unrelated files too often to trust.
const MIN_QUERY_CHARS: usize = 20;
const MIN_QUERY_WORDS: usize = 3;
const MIN_TRIGRAM_DICE: f64 = 0.65;
/// How far the best match must score above the next one to be taken.
const AMBIGUITY_MARGIN: f64 = 0.05;

/// Priority 30 fallback quote matcher using normalized substring & sliding-window
/// character-trigram similarity across workspace text sources (`.tex`, `.typ`, `.md`, `.qmd`, `.rst`).
///
/// It gives at most one hint, and none when the quote is short or matches more than one place
/// about equally well: a wrong hint sends the agent to the wrong file.
#[derive(Debug, Default, Clone, Copy)]
pub struct HeuristicTextResolver;

impl HeuristicTextResolver {
    pub fn new() -> Self {
        Self
    }
}

impl SourceResolver for HeuristicTextResolver {
    fn name(&self) -> &'static str {
        "heuristic"
    }

    fn priority(&self) -> u8 {
        30
    }

    fn resolve(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Result<Vec<SourceHint>, ResolverError> {
        let (raw_query, raw_prefix, raw_suffix) = match &anchor.selector {
            AnchorSelector::PdfText { quote, .. }
            | AnchorSelector::MarkdownBlock {
                quote,
                source_lines: None,
                ..
            } => (
                quote.exact.as_str(),
                quote.prefix.as_str(),
                quote.suffix.as_str(),
            ),
            AnchorSelector::SpatialRegion {
                nearby_text: Some(nearby),
                ..
            } => (nearby.as_str(), "", ""),
            _ => return Ok(Vec::new()),
        };

        let norm_query = normalize_text(raw_query);
        if norm_query.chars().count() < MIN_QUERY_CHARS
            || norm_query.split(' ').count() < MIN_QUERY_WORDS
        {
            return Ok(Vec::new());
        }
        let norm_prefix = normalize_text(raw_prefix);
        let norm_suffix = normalize_text(raw_suffix);

        let canonical_root = canonicalize_workspace_root(workspace_root)?;
        let mut files = Vec::new();
        let mut budget = MAX_RESOLVER_FILES;
        collect_source_files(&canonical_root, &canonical_root, &mut files, &mut budget);
        if files.is_empty() {
            return Ok(Vec::new());
        }

        let query_lower = norm_query.to_lowercase();
        let query_trigrams = char_trigrams(&query_lower);
        let query_line_est = raw_query.lines().count().max(1);

        let mut scored: Vec<(f64, SourceHint)> = Vec::new();

        for (rel, abs) in files {
            let Ok(meta) = fs::metadata(&abs) else {
                continue;
            };
            if meta.len() > MAX_SOURCE_BYTES {
                continue;
            }
            let Ok(source) = fs::read_to_string(&abs) else {
                continue;
            };

            for (score, lines) in match_file_heuristic(
                &source,
                &norm_query,
                &query_trigrams,
                query_line_est,
                &norm_prefix,
                &norm_suffix,
            ) {
                scored.push((
                    score,
                    SourceHint {
                        path: rel.clone(),
                        lines,
                        confidence: SourceConfidence::Heuristic,
                        resolver: self.name().to_string(),
                        note: None,
                    },
                ));
            }
        }

        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        let ambiguous = scored.len() > 1 && scored[0].0 - scored[1].0 < AMBIGUITY_MARGIN;
        if ambiguous {
            return Ok(Vec::new());
        }
        Ok(scored.into_iter().take(1).map(|(_, hint)| hint).collect())
    }
}

/// Walks `dir` for source files, visiting at most `budget` directory entries in total.
fn collect_source_files(
    canonical_root: &Path,
    dir: &Path,
    out: &mut Vec<(SafeRelativePath, PathBuf)>,
    budget: &mut usize,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().take(*budget).map(|e| e.path()).collect();
    *budget -= paths.len();
    paths.sort();

    for path in paths {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if SKIP_DIRS.contains(&name) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_source_files(canonical_root, &path, out, budget);
        } else if meta.is_file() {
            let ext_ok = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| SOURCE_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()));
            if ext_ok {
                if let Some(rel) = jail_external_or_rel_path(
                    canonical_root,
                    canonical_root,
                    &path.to_string_lossy(),
                ) {
                    out.push((rel, path));
                }
            }
        }
    }
}

/// Every exact occurrence of the query in `source`, or else its best fuzzy match, scored.
fn match_file_heuristic(
    source: &str,
    norm_query: &str,
    query_trigrams: &HashSet<(char, char, char)>,
    query_line_est: usize,
    norm_prefix: &str,
    norm_suffix: &str,
) -> Vec<(f64, LineSpan)> {
    let line_ranges = line_byte_ranges(source);
    if line_ranges.is_empty() {
        return Vec::new();
    }

    let stripped_chars = strip_light_markup(source);
    let (norm_doc, byte_map) = normalize_char_stream(&stripped_chars);

    // 1) Exact normalized substring match.
    let mut exact = Vec::new();
    let mut from = 0;
    while let Some(rel) = norm_doc[from..].find(norm_query) {
        let ns = from + rel;
        let ne = ns + norm_query.len();
        let orig_s = byte_map[ns];
        let orig_e = byte_map[ne.saturating_sub(1)];
        let lines = bytes_to_line_span(&line_ranges, orig_s, orig_e + 1);
        let ctx = score_affix_context(&norm_doc, ns, ne, norm_prefix, norm_suffix);
        exact.push((0.85 + 0.15 * ctx, lines));
        let step = norm_doc[ns..].chars().next().map_or(1, char::len_utf8);
        from = ns + step;
    }
    if !exact.is_empty() {
        return exact;
    }

    // 2) Sliding-window character-trigram Dice matcher over line windows.
    if query_trigrams.is_empty() {
        return Vec::new();
    }
    let min_win = 1usize;
    let max_win = (query_line_est + 3).clamp(2, 6).min(line_ranges.len());
    let mut best_window: Option<(f64, LineSpan)> = None;

    for win_size in min_win..=max_win {
        for start_idx in 0..=(line_ranges.len() - win_size) {
            let end_idx = start_idx + win_size - 1;
            let raw_slice = &source[line_ranges[start_idx].0..line_ranges[end_idx].1];
            if raw_slice.trim().is_empty() {
                continue;
            }
            let win_chars = strip_light_markup(raw_slice);
            let win_norm = normalize_char_stream(&win_chars).0.to_lowercase();
            if win_norm.chars().count() < MIN_QUERY_CHARS {
                continue;
            }
            let win_trigrams = char_trigrams(&win_norm);
            let dice = trigram_dice(query_trigrams, &win_trigrams);
            if dice >= MIN_TRIGRAM_DICE {
                let score = dice * 0.80;
                if best_window.is_none_or(|(bs, _)| score > bs) {
                    best_window = Some((
                        score,
                        LineSpan::new((start_idx + 1) as u32, (end_idx + 1) as u32),
                    ));
                }
            }
        }
    }

    best_window.into_iter().collect()
}

fn strip_light_markup(source: &str) -> Vec<(usize, char)> {
    let mut out = Vec::with_capacity(source.len());
    let chars: Vec<(usize, char)> = source.char_indices().collect();
    let mut i = 0;

    while i < chars.len() {
        let (off, ch) = chars[i];
        match ch {
            '`' | '*' | '_' | '{' | '}' => {
                out.push((off, ' '));
                i += 1;
            }
            '\\' => {
                // Skip LaTeX command names like `\section{` or `\emph{` while preserving inner text.
                let mut j = i + 1;
                while j < chars.len() && chars[j].1.is_ascii_alphabetic() {
                    j += 1;
                }
                if j > i + 1 {
                    out.push((off, ' '));
                    i = j;
                } else {
                    i += 1;
                }
            }
            _ => {
                out.push((off, ch));
                i += 1;
            }
        }
    }
    out
}

fn char_trigrams(text: &str) -> HashSet<(char, char, char)> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() < 3 {
        return HashSet::new();
    }
    chars.windows(3).map(|w| (w[0], w[1], w[2])).collect()
}

fn trigram_dice(a: &HashSet<(char, char, char)>, b: &HashSet<(char, char, char)>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let intersection = a.iter().filter(|t| b.contains(t)).count() as f64;
    (2.0 * intersection) / ((a.len() + b.len()) as f64)
}
