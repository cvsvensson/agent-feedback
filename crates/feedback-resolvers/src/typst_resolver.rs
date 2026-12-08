use std::collections::{HashSet, VecDeque};
use std::path::Path;

use feedback_domain::{
    line_byte_ranges, AnchorSelector, ArtifactAnchor, ArtifactTarget, LineSpan, MediaType,
    SafeRelativePath, SourceConfidence, SourceHint,
};
use typst_syntax::{parse, LinkedNode, SyntaxKind};

use crate::error::ResolverError;
use crate::heading_path::HeadingPath;
use crate::pipeline::{ArtifactScratch, SourceResolver};
use crate::util::{
    bytes_to_line_span, canonicalize_workspace_root, jail_external_or_rel_path,
    normalize_char_stream, normalize_text, read_bounded_to_string, resolve_jailed_path,
    score_affix_context, strip_caption_prefix, MAX_RESOLVER_FILES,
};

/// Most Typst source bytes parsed for one document, across all the files it includes.
const MAX_TYPST_SOURCE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone)]
struct TypstFigure {
    caption_norm: String,
    lines: LineSpan,
    heading_path: HeadingPath,
}

#[derive(Debug, Clone)]
struct TypstHeadingPoint {
    byte_offset: usize,
    heading_path: HeadingPath,
}

#[derive(Debug, Clone)]
pub struct ParsedTypstFile {
    pub path: SafeRelativePath,
    line_ranges: Vec<(usize, usize)>,
    norm_text: String,
    byte_map: Vec<usize>,
    headings: Vec<TypstHeadingPoint>,
    figures: Vec<TypstFigure>,
}

impl ParsedTypstFile {
    pub fn parse(path: SafeRelativePath, source: &str) -> Self {
        let root = parse(source);
        let linked = LinkedNode::new(&root);
        let line_ranges = line_byte_ranges(source);

        let mut plain_chars: Vec<(usize, char)> = Vec::with_capacity(source.len());
        let mut heading_stack: Vec<(usize, HeadingPath)> = Vec::new();
        let mut headings: Vec<TypstHeadingPoint> = Vec::new();
        let mut figures: Vec<TypstFigure> = Vec::new();

        walk_typst_node(
            &linked,
            &line_ranges,
            &mut plain_chars,
            &mut heading_stack,
            &mut headings,
            &mut figures,
        );

        let (norm_text, byte_map) = normalize_char_stream(&plain_chars);
        Self {
            path,
            line_ranges,
            norm_text,
            byte_map,
            headings,
            figures,
        }
    }

    fn heading_path_at_byte(&self, orig_byte: usize) -> HeadingPath {
        let idx = self
            .headings
            .partition_point(|h| h.byte_offset <= orig_byte);
        idx.checked_sub(1)
            .map(|i| self.headings[i].heading_path.clone())
            .unwrap_or_default()
    }
}

/// CST-based Typst inverse-search resolver (Priority 20, `SourceConfidence::High`).
#[derive(Debug, Default, Clone, Copy)]
pub struct TypstResolver;

impl TypstResolver {
    pub fn new() -> Self {
        Self
    }
}

impl SourceResolver for TypstResolver {
    fn name(&self) -> &'static str {
        "typst"
    }

    fn priority(&self) -> u8 {
        20
    }

    fn resolve(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Result<Vec<SourceHint>, ResolverError> {
        self.resolve_in(workspace_root, anchor, &ArtifactScratch::default())
    }

    fn resolve_in(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
        scratch: &ArtifactScratch,
    ) -> Result<Vec<SourceHint>, ResolverError> {
        let ArtifactTarget::WorkspaceFile {
            path,
            media_type: MediaType::Pdf,
            ..
        } = &anchor.target
        else {
            return Ok(Vec::new());
        };

        let canonical_root = canonicalize_workspace_root(workspace_root)?;
        let pdf_abs = match resolve_jailed_path(&canonical_root, path) {
            Ok(p) => p,
            Err(_) => return Ok(Vec::new()),
        };

        let parsed = scratch.typst.get_or_init(|| {
            discover_typst_files(&canonical_root, &pdf_abs)
                .into_iter()
                .map(|(rel, src)| ParsedTypstFile::parse(rel, &src))
                .collect()
        });
        Ok(match_anchor_in_typst(parsed, &anchor.selector))
    }
}

/// The Typst sources of the document compiled to `pdf_abs`: its entry file and what that
/// includes, up to [`MAX_TYPST_SOURCE_BYTES`] in all.
fn discover_typst_files(canonical_root: &Path, pdf_abs: &Path) -> Vec<(SafeRelativePath, String)> {
    let Some(pdf_dir) = pdf_abs.parent() else {
        return Vec::new();
    };
    let Some(stem) = pdf_abs.file_stem().and_then(|s| s.to_str()) else {
        return Vec::new();
    };

    let mut seeds: Vec<SafeRelativePath> = Vec::new();
    let stem_typ = pdf_dir.join(format!("{stem}.typ"));
    if stem_typ.is_file() {
        if let Some(rel) = jail_external_or_rel_path(canonical_root, pdf_dir, &stem_typ.to_string_lossy()) {
            seeds.push(rel);
        }
    }

    // Check `typst.toml` entrypoint in `pdf_dir` or `canonical_root`.
    for dir in [pdf_dir, canonical_root] {
        let manifest = jail_external_or_rel_path(canonical_root, dir, "typst.toml")
            .and_then(|rel| resolve_jailed_path(canonical_root, &rel).ok())
            .and_then(|abs| read_bounded_to_string(&abs));
        if let Some(entry) = manifest.as_deref().and_then(extract_typst_toml_entrypoint) {
            if let Some(rel) = jail_external_or_rel_path(canonical_root, dir, &entry) {
                if !seeds.contains(&rel) {
                    seeds.push(rel);
                }
            }
        }
    }

    if seeds.is_empty() {
        let main_typ = pdf_dir.join("main.typ");
        if main_typ.is_file() {
            if let Some(rel) =
                jail_external_or_rel_path(canonical_root, pdf_dir, &main_typ.to_string_lossy())
            {
                seeds.push(rel);
            }
        }
    }

    let mut visited: HashSet<SafeRelativePath> = HashSet::new();
    let mut queue: VecDeque<SafeRelativePath> = seeds.into_iter().collect();
    let mut ordered = Vec::new();
    let mut total_bytes = 0;

    while let Some(rel) = queue.pop_front() {
        if visited.len() >= MAX_RESOLVER_FILES {
            break;
        }
        if !visited.insert(rel.clone()) {
            continue;
        }
        let Ok(abs) = resolve_jailed_path(canonical_root, &rel) else {
            continue;
        };
        if !abs.is_file() {
            continue;
        }
        let Some(src) = read_bounded_to_string(&abs) else {
            continue;
        };
        if total_bytes + src.len() > MAX_TYPST_SOURCE_BYTES {
            continue;
        }
        total_bytes += src.len();
        let parent_dir = abs.parent().unwrap_or(canonical_root);
        for inc in extract_typst_includes(&src) {
            if let Some(inc_rel) = jail_external_or_rel_path(canonical_root, parent_dir, &inc) {
                if !visited.contains(&inc_rel) {
                    queue.push_back(inc_rel);
                }
            }
        }
        ordered.push((rel, src));
    }

    ordered
}

fn extract_typst_toml_entrypoint(raw: &str) -> Option<String> {
    let val: toml::Value = toml::from_str(raw).ok()?;
    val.get("package")
        .and_then(|pkg| pkg.get("entrypoint"))
        .and_then(toml::Value::as_str)
        .or_else(|| val.get("entrypoint").and_then(toml::Value::as_str))
        .map(str::to_string)
}

fn extract_typst_includes(source: &str) -> Vec<String> {
    let root = parse(source);
    let mut includes = Vec::new();
    collect_includes_recursive(&root, &mut includes);
    includes
}

fn collect_includes_recursive(node: &typst_syntax::SyntaxNode, out: &mut Vec<String>) {
    if node.kind() == SyntaxKind::ModuleInclude {
        for child in node.children() {
            if child.kind() == SyntaxKind::Str {
                let raw = child.full_text();
                let unquoted = raw.trim_matches('"');
                if !unquoted.is_empty() {
                    out.push(unquoted.to_string());
                }
            }
        }
    }
    for child in node.children() {
        collect_includes_recursive(child, out);
    }
}

fn walk_typst_node(
    node: &LinkedNode<'_>,
    line_ranges: &[(usize, usize)],
    plain_chars: &mut Vec<(usize, char)>,
    heading_stack: &mut Vec<(usize, HeadingPath)>,
    headings: &mut Vec<TypstHeadingPoint>,
    figures: &mut Vec<TypstFigure>,
) {
    match node.kind() {
        SyntaxKind::LineComment
        | SyntaxKind::BlockComment
        | SyntaxKind::Shebang
        | SyntaxKind::Label
        | SyntaxKind::LetBinding
        | SyntaxKind::SetRule
        | SyntaxKind::ShowRule
        | SyntaxKind::ModuleImport
        | SyntaxKind::ModuleInclude => return,

        SyntaxKind::Heading => {
            let mut level = 1usize;
            let mut title_chars: Vec<(usize, char)> = Vec::new();
            for child in node.children() {
                match child.kind() {
                    SyntaxKind::HeadingMarker => {
                        level = child.get().full_text().chars().filter(|&c| c == '=').count().max(1);
                    }
                    SyntaxKind::Label => {}
                    _ => collect_plain_chars(&child, &mut title_chars),
                }
            }
            let title = normalize_char_stream(&title_chars).0;
            while heading_stack
                .last()
                .is_some_and(|(existing_lvl, _)| *existing_lvl >= level)
            {
                heading_stack.pop();
            }
            let parent = current_heading_path(heading_stack);
            if !title.is_empty() {
                heading_stack.push((level, parent.child(title)));
            }
            headings.push(TypstHeadingPoint {
                byte_offset: node.offset(),
                heading_path: current_heading_path(heading_stack),
            });
            plain_chars.extend(title_chars);
            plain_chars.push((node.offset() + node.len(), ' '));
            return;
        }

        SyntaxKind::FuncCall => {
            if is_figure_func_call(node) {
                let heading_path = current_heading_path(heading_stack);
                let fig_lines =
                    bytes_to_line_span(line_ranges, node.offset(), node.offset() + node.len());
                if let Some(caption_chars) = extract_figure_caption_chars(node) {
                    let caption_norm = normalize_char_stream(&caption_chars).0;
                    if !caption_norm.is_empty() {
                        figures.push(TypstFigure {
                            caption_norm,
                            lines: fig_lines,
                            heading_path,
                        });
                    }
                }
            }
            // Only extract visible content blocks and captions from function calls, avoiding
            // raw code parameters (`width: 80%`, `stroke: ...`).
            for child in node.children() {
                if child.kind() == SyntaxKind::Args {
                    for arg in child.children() {
                        match arg.kind() {
                            SyntaxKind::ContentBlock => {
                                walk_typst_node(
                                    &arg,
                                    line_ranges,
                                    plain_chars,
                                    heading_stack,
                                    headings,
                                    figures,
                                );
                            }
                            SyntaxKind::Named
                                if named_arg_key(&arg).as_deref() == Some("caption") =>
                            {
                                for named_child in arg.children() {
                                    if matches!(
                                        named_child.kind(),
                                        SyntaxKind::ContentBlock | SyntaxKind::Str
                                    ) {
                                        collect_plain_chars(&named_child, plain_chars);
                                    }
                                }
                                plain_chars.push((arg.offset() + arg.len(), ' '));
                            }
                            _ => {}
                        }
                    }
                }
            }
            return;
        }

        SyntaxKind::Text => {
            let txt = node.get().leaf_text();
            for (rel_off, ch) in txt.char_indices() {
                plain_chars.push((node.offset() + rel_off, ch));
            }
            return;
        }

        SyntaxKind::Space | SyntaxKind::Parbreak | SyntaxKind::Linebreak => {
            let txt = node.get().leaf_text();
            if txt.contains('\n') {
                plain_chars.push((node.offset(), '\n'));
            } else {
                plain_chars.push((node.offset(), ' '));
            }
            return;
        }

        SyntaxKind::SmartQuote => {
            if let Some(ch) = node.get().leaf_text().chars().next() {
                plain_chars.push((node.offset(), ch));
            }
            return;
        }

        SyntaxKind::Escape => {
            let txt = node.get().leaf_text();
            if let Some(ch) = txt.chars().nth(1) {
                plain_chars.push((node.offset(), ch));
            }
            return;
        }

        SyntaxKind::Shorthand => {
            let txt = node.get().leaf_text();
            let decoded = match txt.as_str() {
                "~" => " ",
                "---" => "—",
                "--" => "–",
                "-?" => "",
                other => other,
            };
            for ch in decoded.chars() {
                plain_chars.push((node.offset(), ch));
            }
            return;
        }

        SyntaxKind::Raw => {
            for child in node.children() {
                match child.kind() {
                    SyntaxKind::RawDelim | SyntaxKind::RawLang | SyntaxKind::RawTrimmed => {}
                    SyntaxKind::Text => {
                        let txt = child.get().leaf_text();
                        for (rel_off, ch) in txt.char_indices() {
                            plain_chars.push((child.offset() + rel_off, ch));
                        }
                    }
                    _ => collect_plain_chars(&child, plain_chars),
                }
            }
            return;
        }

        SyntaxKind::Strong | SyntaxKind::Emph => {
            for child in node.children() {
                if !matches!(child.kind(), SyntaxKind::Star | SyntaxKind::Underscore) {
                    walk_typst_node(
                        &child,
                        line_ranges,
                        plain_chars,
                        heading_stack,
                        headings,
                        figures,
                    );
                }
            }
            return;
        }

        _ => {}
    }

    for child in node.children() {
        walk_typst_node(
            &child,
            line_ranges,
            plain_chars,
            heading_stack,
            headings,
            figures,
        );
    }
}

fn current_heading_path(heading_stack: &[(usize, HeadingPath)]) -> HeadingPath {
    heading_stack.last().map(|(_, p)| p.clone()).unwrap_or_default()
}

fn collect_plain_chars(node: &LinkedNode<'_>, out: &mut Vec<(usize, char)>) {
    match node.kind() {
        SyntaxKind::LineComment
        | SyntaxKind::BlockComment
        | SyntaxKind::Star
        | SyntaxKind::Underscore
        | SyntaxKind::LeftBracket
        | SyntaxKind::RightBracket
        | SyntaxKind::Hash
        | SyntaxKind::Label => return,

        SyntaxKind::Text => {
            let txt = node.get().leaf_text();
            for (rel_off, ch) in txt.char_indices() {
                out.push((node.offset() + rel_off, ch));
            }
            return;
        }
        SyntaxKind::Str => {
            let txt = node.get().leaf_text();
            let inner = txt.trim_matches('"');
            for (rel_off, ch) in inner.char_indices() {
                out.push((node.offset() + 1 + rel_off, ch));
            }
            return;
        }
        SyntaxKind::Space | SyntaxKind::Parbreak | SyntaxKind::Linebreak => {
            let txt = node.get().leaf_text();
            if txt.contains('\n') {
                out.push((node.offset(), '\n'));
            } else {
                out.push((node.offset(), ' '));
            }
            return;
        }
        SyntaxKind::SmartQuote => {
            if let Some(ch) = node.get().leaf_text().chars().next() {
                out.push((node.offset(), ch));
            }
            return;
        }
        SyntaxKind::Raw => {
            for child in node.children() {
                if !matches!(
                    child.kind(),
                    SyntaxKind::RawDelim | SyntaxKind::RawLang | SyntaxKind::RawTrimmed
                ) {
                    collect_plain_chars(&child, out);
                }
            }
            return;
        }
        _ => {}
    }

    for child in node.children() {
        collect_plain_chars(&child, out);
    }
}

fn is_figure_func_call(node: &LinkedNode<'_>) -> bool {
    node.children()
        .next()
        .is_some_and(|callee| callee.kind() == SyntaxKind::Ident && callee.get().leaf_text() == "figure")
}

fn named_arg_key(arg: &LinkedNode<'_>) -> Option<String> {
    arg.children()
        .find(|c| c.kind() == SyntaxKind::Ident)
        .map(|id| id.get().leaf_text().to_string())
}

fn extract_figure_caption_chars(func_node: &LinkedNode<'_>) -> Option<Vec<(usize, char)>> {
    let args = func_node
        .children()
        .find(|c| c.kind() == SyntaxKind::Args)?;
    for arg in args.children() {
        if arg.kind() == SyntaxKind::Named && named_arg_key(&arg).as_deref() == Some("caption") {
            let mut chars = Vec::new();
            for child in arg.children() {
                if matches!(child.kind(), SyntaxKind::ContentBlock | SyntaxKind::Str) {
                    collect_plain_chars(&child, &mut chars);
                }
            }
            return Some(chars);
        }
    }
    None
}

fn match_anchor_in_typst(files: &[ParsedTypstFile], selector: &AnchorSelector) -> Vec<SourceHint> {
    match selector {
        AnchorSelector::PdfText {
            quote,
            outline_path,
            ..
        } => {
            let norm_exact = normalize_text(&quote.exact);
            if norm_exact.is_empty() {
                return Vec::new();
            }
            let norm_prefix = normalize_text(&quote.prefix);
            let norm_suffix = normalize_text(&quote.suffix);

            let mut scored: Vec<(f64, SourceHint)> = Vec::new();
            for file in files {
                let mut search_from = 0;
                while let Some(rel) = file.norm_text[search_from..].find(&norm_exact) {
                    let ns = search_from + rel;
                    let ne = ns + norm_exact.len();
                    let orig_start = file.byte_map[ns];
                    let orig_end = file.byte_map[ne.saturating_sub(1)];
                    let lines = bytes_to_line_span(&file.line_ranges, orig_start, orig_end + 1);

                    let ctx_score = score_affix_context(
                        &file.norm_text,
                        ns,
                        ne,
                        &norm_prefix,
                        &norm_suffix,
                    );
                    let heading_bonus = file
                        .heading_path_at_byte(orig_start)
                        .outline_match_bonus(outline_path);
                    let score = 0.75 * ctx_score + 0.25 * heading_bonus;

                    scored.push((
                        score,
                        SourceHint {
                            path: file.path.clone(),
                            lines,
                            confidence: SourceConfidence::High,
                            resolver: "typst".to_string(),
                            note: None,
                        },
                    ));

                    let step = file.norm_text[ns..]
                        .chars()
                        .next()
                        .map_or(1, char::len_utf8);
                    search_from = ns + step;
                }
            }

            scored.sort_by(|a, b| {
                b.0.partial_cmp(&a.0)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.1.path.cmp(&b.1.path))
                    .then_with(|| a.1.lines.start_line.cmp(&b.1.lines.start_line))
            });
            scored.into_iter().take(3).map(|(_, h)| h).collect()
        }

        AnchorSelector::SpatialRegion {
            nearby_text: Some(nearby),
            outline_path,
            ..
        } => {
            let caption_needle = strip_caption_prefix(nearby);
            if caption_needle.is_empty() {
                return Vec::new();
            }

            // 1) Try exact/substring match against `#figure(..., caption: ...)` blocks first.
            let mut fig_hits: Vec<(f64, SourceHint)> = Vec::new();
            for file in files {
                for fig in &file.figures {
                    let matches = fig.caption_norm == caption_needle
                        || fig.caption_norm.contains(&caption_needle)
                        || caption_needle.contains(&fig.caption_norm);
                    if matches {
                        let exact_bonus = if fig.caption_norm == caption_needle {
                            0.7
                        } else {
                            0.4
                        };
                        let heading_bonus = fig.heading_path.outline_match_bonus(outline_path);
                        fig_hits.push((
                            exact_bonus + 0.3 * heading_bonus,
                            SourceHint {
                                path: file.path.clone(),
                                lines: fig.lines,
                                confidence: SourceConfidence::High,
                                resolver: "typst".to_string(),
                                note: Some("matched Typst #figure caption".to_string()),
                            },
                        ));
                    }
                }
            }
            if !fig_hits.is_empty() {
                fig_hits.sort_by(|a, b| {
                    b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal)
                });
                return fig_hits.into_iter().take(2).map(|(_, h)| h).collect();
            }

            // 2) Fall back to plain-text search in Typst content.
            let norm_nearby = normalize_text(nearby);
            for file in files {
                if let Some(ns) = file.norm_text.find(&norm_nearby) {
                    let ne = ns + norm_nearby.len();
                    let orig_start = file.byte_map[ns];
                    let orig_end = file.byte_map[ne.saturating_sub(1)];
                    let lines = bytes_to_line_span(&file.line_ranges, orig_start, orig_end + 1);
                    return vec![SourceHint {
                        path: file.path.clone(),
                        lines,
                        confidence: SourceConfidence::High,
                        resolver: "typst".to_string(),
                        note: None,
                    }];
                }
            }

            Vec::new()
        }

        _ => Vec::new(),
    }
}
