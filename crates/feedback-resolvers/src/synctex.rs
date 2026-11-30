use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, LineSpan, MediaType, SafeRelativePath,
    SourceConfidence, SourceHint,
};
use flate2::read::GzDecoder;

use crate::coords::{
    sample_points_for_geometry, sp_to_bp, unrotate_norm_rect, PdfPointBp, PdfRectBp,
};
use crate::error::ResolverError;
use crate::pipeline::SourceResolver;
use crate::util::{canonicalize_workspace_root, jail_external_or_rel_path, resolve_jailed_path};

const MAX_SYNCTEX_DECOMPRESSED_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncTexNodeKind {
    VBoxContainer,
    HBoxContainer,
    VBoxLeaf,
    HBoxLeaf,
    Current,
    Kern,
    Glue,
    Math,
    Form,
}

impl SyncTexNodeKind {
    const fn is_container(self) -> bool {
        matches!(self, Self::VBoxContainer | Self::HBoxContainer)
    }
}

#[derive(Debug, Clone)]
pub struct SyncTexNode {
    pub file_path: SafeRelativePath,
    pub line: u32,
    pub kind: SyncTexNodeKind,
    pub depth: u16,
    pub x_bp: f64,
    pub y_bp: f64,
    pub w_bp: f64,
    pub h_bp: f64,
    pub d_bp: f64,
}

impl SyncTexNode {
    /// Canonical top-left bounding box `[x_min, x_max] x [y_min, y_max]` in PDF big points (`bp`).
    pub fn bbox_bp(&self) -> PdfRectBp {
        let (x_min, x_max) = if self.w_bp >= 0.0 {
            (self.x_bp, self.x_bp + self.w_bp)
        } else {
            (self.x_bp + self.w_bp, self.x_bp)
        };

        let (y_min, y_max) = if self.h_bp == 0.0 && self.d_bp == 0.0 {
            (self.y_bp, self.y_bp)
        } else if self.y_bp - self.h_bp < 0.0 {
            // Shipout/root page vbox anchored at top-left margin `(x, y)` with downward extent.
            (self.y_bp, self.y_bp + self.h_bp + self.d_bp)
        } else {
            (self.y_bp - self.h_bp, self.y_bp + self.d_bp)
        };

        PdfRectBp {
            x_min,
            y_min,
            x_max,
            y_max,
        }
    }

    fn area_bp(&self) -> f64 {
        let b = self.bbox_bp();
        (b.x_max - b.x_min).max(0.0) * (b.y_max - b.y_min).max(0.0)
    }

    fn distance_sq(&self, pt: PdfPointBp) -> f64 {
        let b = self.bbox_bp();
        let dx = if pt.x < b.x_min {
            b.x_min - pt.x
        } else if pt.x > b.x_max {
            pt.x - b.x_max
        } else {
            0.0
        };
        let dy = if pt.y < b.y_min {
            b.y_min - pt.y
        } else if pt.y > b.y_max {
            pt.y - b.y_max
        } else {
            0.0
        };
        dx * dx + dy * dy
    }
}

/// Parsed SyncTeX index grouped by 1-based PDF page number.
#[derive(Debug, Clone, Default)]
pub struct SyncTexIndex {
    pub pages: HashMap<u32, Vec<SyncTexNode>>,
}

impl SyncTexIndex {
    /// Parses a `.synctex` or `.synctex.gz` text payload, jailing `Input:` paths inside `canonical_root`.
    pub fn parse(
        content: &str,
        canonical_root: &Path,
        pdf_dir: &Path,
    ) -> Self {
        let mut inputs: HashMap<u32, SafeRelativePath> = HashMap::new();
        let mut unit: f64 = 1.0;
        let mut magnification: f64 = 1000.0;
        let mut x_offset_raw: f64 = 0.0;
        let mut y_offset_raw: f64 = 0.0;

        let mut pages: HashMap<u32, Vec<SyncTexNode>> = HashMap::new();
        let mut current_page: Option<u32> = None;
        let mut depth: u16 = 0;
        let mut in_content = false;

        for raw_line in content.lines() {
            let line = raw_line.trim_end_matches('\r');
            if line.is_empty() {
                continue;
            }
            if line == "Content:" {
                in_content = true;
                continue;
            }
            if line.starts_with("Postamble:") || line.starts_with("Post scriptum:") {
                in_content = false;
                current_page = None;
                continue;
            }

            if !in_content {
                if let Some(rest) = line.strip_prefix("Input:") {
                    if let Some((tag_str, path_str)) = rest.split_once(':') {
                        if let Ok(tag) = tag_str.trim().parse::<u32>() {
                            if let Some(rel) =
                                jail_external_or_rel_path(canonical_root, pdf_dir, path_str)
                            {
                                inputs.insert(tag, rel);
                            }
                        }
                    }
                } else if let Some(val) = line.strip_prefix("Unit:") {
                    if let Ok(v) = val.trim().parse::<f64>() {
                        if v.is_finite() && v > 0.0 {
                            unit = v;
                        }
                    }
                } else if let Some(val) = line.strip_prefix("Magnification:") {
                    if let Ok(v) = val.trim().parse::<f64>() {
                        if v.is_finite() && v > 0.0 {
                            magnification = v;
                        }
                    }
                } else if let Some(val) = line.strip_prefix("X Offset:") {
                    if let Ok(v) = val.trim().parse::<f64>() {
                        if v.is_finite() {
                            x_offset_raw = v;
                        }
                    }
                } else if let Some(val) = line.strip_prefix("Y Offset:") {
                    if let Ok(v) = val.trim().parse::<f64>() {
                        if v.is_finite() {
                            y_offset_raw = v;
                        }
                    }
                }
                continue;
            }

            // Inside `Content:` section.
            if line.starts_with('!') {
                continue;
            }
            if let Some(rest) = line.strip_prefix('{') {
                if let Ok(page_num) = rest.trim().parse::<u32>() {
                    current_page = Some(page_num);
                    depth = 0;
                    pages.entry(page_num).or_default();
                }
                continue;
            }
            if line == "}" {
                current_page = None;
                depth = 0;
                continue;
            }

            let Some(page_num) = current_page else {
                continue;
            };

            let first = line.as_bytes()[0];
            match first {
                b']' | b')' => {
                    depth = depth.saturating_sub(1);
                }
                b'[' | b'(' | b'v' | b'h' | b'k' | b'x' | b'g' | b'$' | b'f' => {
                    let kind = match first {
                        b'[' => SyncTexNodeKind::VBoxContainer,
                        b'(' => SyncTexNodeKind::HBoxContainer,
                        b'v' => SyncTexNodeKind::VBoxLeaf,
                        b'h' => SyncTexNodeKind::HBoxLeaf,
                        b'k' => SyncTexNodeKind::Kern,
                        b'x' => SyncTexNodeKind::Current,
                        b'g' => SyncTexNodeKind::Glue,
                        b'$' => SyncTexNodeKind::Math,
                        b'f' => SyncTexNodeKind::Form,
                        _ => unreachable!(),
                    };

                    let sp_factor = unit * (magnification / 1000.0);
                    if let Some(node) = parse_synctex_record(
                        &line[1..],
                        kind,
                        depth,
                        sp_factor,
                        x_offset_raw,
                        y_offset_raw,
                        &inputs,
                    ) {
                        if let Some(page_nodes) = pages.get_mut(&page_num) {
                            page_nodes.push(node);
                        }
                    }
                    if kind.is_container() {
                        depth = depth.saturating_add(1);
                    }
                }
                _ => {}
            }
        }

        Self { pages }
    }

    /// Finds the best matching node on `page` for a canonical top-left `bp` point.
    pub fn hit_test_point(&self, page: u32, pt: PdfPointBp) -> Option<&SyncTexNode> {
        let nodes = self.pages.get(&page)?;
        if nodes.is_empty() {
            return None;
        }

        // 1) Enclosing leaf/content boxes (`h`, `v`, `x`, `k`, `g`, `$`, `f`) sorted by smallest area.
        let best_enclosing_leaf = nodes
            .iter()
            .filter(|n| !n.kind.is_container() && n.distance_sq(pt) == 0.0)
            .min_by(|a, b| {
                a.area_bp()
                    .partial_cmp(&b.area_bp())
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.depth.cmp(&a.depth))
                    .then_with(|| a.line.cmp(&b.line))
            });
        if best_enclosing_leaf.is_some() {
            return best_enclosing_leaf;
        }

        // 2) Nearest leaf node for proximity check against enclosing containers.
        let nearest_leaf = nodes
            .iter()
            .filter(|n| !n.kind.is_container())
            .min_by(|a, b| {
                a.distance_sq(pt)
                    .partial_cmp(&b.distance_sq(pt))
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.area_bp().partial_cmp(&b.area_bp()).unwrap_or(std::cmp::Ordering::Equal))
            });

        // 3) Enclosing non-root container boxes (`depth >= 1`, e.g. `\begin{figure}` boxes).
        let best_enclosing_inner_container = nodes
            .iter()
            .filter(|n| n.kind.is_container() && n.depth >= 1 && n.distance_sq(pt) == 0.0)
            .min_by(|a, b| {
                b.depth
                    .cmp(&a.depth)
                    .then_with(|| {
                        a.area_bp()
                            .partial_cmp(&b.area_bp())
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
            });

        if let Some(container) = best_enclosing_inner_container {
            let container_height = (container.bbox_bp().y_max - container.bbox_bp().y_min).abs();
            if let Some(leaf) = nearest_leaf {
                let leaf_dist = leaf.distance_sq(pt).sqrt();
                if leaf_dist <= 8.0 && container_height > 200.0 {
                    return Some(leaf);
                }
            }
            return Some(container);
        }

        // 4) Nearest leaf or inner container, falling back to depth-0 container only as last resort.
        if let Some(leaf) = nearest_leaf {
            return Some(leaf);
        }

        nodes
            .iter()
            .filter(|n| n.depth >= 1)
            .min_by(|a, b| {
                a.distance_sq(pt)
                    .partial_cmp(&b.distance_sq(pt))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .or_else(|| {
                nodes.iter().min_by(|a, b| {
                    a.distance_sq(pt)
                        .partial_cmp(&b.distance_sq(pt))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
            })
    }

    /// Finds leaf nodes on `page` overlapping a canonical top-left `bp` rectangle.
    pub fn nodes_overlapping_rect(&self, page: u32, rect: PdfRectBp) -> Vec<&SyncTexNode> {
        let Some(nodes) = self.pages.get(&page) else {
            return Vec::new();
        };
        let tol = 1.5;
        nodes
            .iter()
            .filter(|n| !n.kind.is_container())
            .filter(|n| {
                let b = n.bbox_bp();
                b.x_max >= rect.x_min - tol
                    && b.x_min <= rect.x_max + tol
                    && b.y_max >= rect.y_min - tol
                    && b.y_min <= rect.y_max + tol
            })
            .collect()
    }
}

fn parse_synctex_record(
    rest: &str,
    kind: SyncTexNodeKind,
    depth: u16,
    sp_factor: f64,
    x_offset_raw: f64,
    y_offset_raw: f64,
    inputs: &HashMap<u32, SafeRelativePath>,
) -> Option<SyncTexNode> {
    let mut sections = rest.split(':');
    let src_part = sections.next()?;
    let pos_part = sections.next()?;
    let size_part = sections.next();

    let mut src_nums = src_part.split(',');
    let tag: u32 = src_nums.next()?.trim().parse().ok()?;
    let line: u32 = src_nums.next()?.trim().parse().ok()?;
    if line == 0 {
        return None;
    }
    let file_path = inputs.get(&tag)?.clone();

    let (x_str, y_str) = pos_part.split_once(',')?;
    let x_raw: f64 = x_str.trim().parse().ok()?;
    let y_raw: f64 = y_str.trim().parse().ok()?;

    let (w_raw, h_raw, d_raw) = match size_part {
        Some(sizes) => {
            let mut size_nums = sizes.split(',');
            let w: f64 = size_nums.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0.0);
            let h: f64 = size_nums.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0.0);
            let d: f64 = size_nums.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0.0);
            (w, h, d)
        }
        None => (0.0, 0.0, 0.0),
    };

    Some(SyncTexNode {
        file_path,
        line,
        kind,
        depth,
        x_bp: sp_to_bp((x_raw + x_offset_raw) * sp_factor),
        y_bp: sp_to_bp((y_raw + y_offset_raw) * sp_factor),
        w_bp: sp_to_bp(w_raw * sp_factor),
        h_bp: sp_to_bp(h_raw * sp_factor),
        d_bp: sp_to_bp(d_raw * sp_factor),
    })
}

/// Deterministic SyncTeX inverse-search resolver (Priority 10).
///
/// Uses pure-Rust `.synctex.gz`/`.synctex` parsing via `flate2`, with optional `synctex edit`
/// CLI fallback if a sidecar couldn't be parsed directly.
#[derive(Debug, Default, Clone, Copy)]
pub struct SyncTeXResolver {
    pub allow_cli_fallback: bool,
}

impl SyncTeXResolver {
    pub fn new() -> Self {
        Self {
            allow_cli_fallback: true,
        }
    }

    pub fn pure_rust_only() -> Self {
        Self {
            allow_cli_fallback: false,
        }
    }
}

impl SourceResolver for SyncTeXResolver {
    fn name(&self) -> &'static str {
        "synctex"
    }

    fn priority(&self) -> u8 {
        10
    }

    fn resolve(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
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
        let pdf_dir = pdf_abs.parent().unwrap_or(&canonical_root);

        if let Some(index) = load_synctex_index(&canonical_root, &pdf_abs, pdf_dir)? {
            let hints = resolve_with_index(&index, &anchor.selector)?;
            if !hints.is_empty() {
                return Ok(hints);
            }
        }

        if self.allow_cli_fallback {
            return resolve_with_cli_fallback(&canonical_root, &pdf_abs, pdf_dir, &anchor.selector);
        }

        Ok(Vec::new())
    }
}

pub fn load_synctex_index(
    canonical_root: &Path,
    pdf_abs: &Path,
    pdf_dir: &Path,
) -> Result<Option<SyncTexIndex>, ResolverError> {
    let Some(sidecar) = find_synctex_sidecar(pdf_abs) else {
        return Ok(None);
    };

    let content = if sidecar
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("gz"))
    {
        let file = File::open(&sidecar)?;
        let mut decoder = GzDecoder::new(file).take(MAX_SYNCTEX_DECOMPRESSED_BYTES + 1);
        let mut bytes = Vec::new();
        decoder.read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_SYNCTEX_DECOMPRESSED_BYTES {
            return Err(ResolverError::Parse {
                path: sidecar.display().to_string(),
                message: "synctex.gz exceeds decompressed size limit".to_string(),
            });
        }
        String::from_utf8_lossy(&bytes).into_owned()
    } else {
        fs::read_to_string(&sidecar)?
    };

    Ok(Some(SyncTexIndex::parse(&content, canonical_root, pdf_dir)))
}

fn find_synctex_sidecar(pdf_abs: &Path) -> Option<PathBuf> {
    let dir = pdf_abs.parent()?;
    let stem = pdf_abs.file_stem()?.to_str()?;
    let file_name = pdf_abs.file_name()?.to_str()?;

    let candidates = [
        dir.join(format!("{stem}.synctex.gz")),
        dir.join(format!("{stem}.synctex")),
        dir.join(format!("{file_name}.synctex.gz")),
        dir.join(format!("{file_name}.synctex")),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

fn resolve_with_index(
    index: &SyncTexIndex,
    selector: &AnchorSelector,
) -> Result<Vec<SourceHint>, ResolverError> {
    let mut hits: Vec<(SafeRelativePath, u32)> = Vec::new();

    match selector {
        AnchorSelector::PdfText { segments, .. } => {
            for seg in segments {
                for rect in &seg.rects {
                    let bp_rect = unrotate_norm_rect(rect, &seg.viewport)?;
                    let overlapping = index.nodes_overlapping_rect(seg.page, bp_rect);
                    if !overlapping.is_empty() {
                        for node in overlapping {
                            hits.push((node.file_path.clone(), node.line));
                        }
                    } else {
                        let w = bp_rect.x_max - bp_rect.x_min;
                        let yc = 0.5 * (bp_rect.y_min + bp_rect.y_max);
                        let start_pt = PdfPointBp {
                            x: bp_rect.x_min + 0.05 * w,
                            y: yc,
                        };
                        let end_pt = PdfPointBp {
                            x: bp_rect.x_max - 0.05 * w,
                            y: yc,
                        };
                        if let Some(n) = index.hit_test_point(seg.page, start_pt) {
                            hits.push((n.file_path.clone(), n.line));
                        }
                        if let Some(n) = index.hit_test_point(seg.page, end_pt) {
                            hits.push((n.file_path.clone(), n.line));
                        }
                    }
                }
            }
        }
        AnchorSelector::SpatialRegion {
            page: Some(page),
            geometry,
            viewport,
            ..
        } => {
            let pts = sample_points_for_geometry(geometry, viewport)?;
            for pt in pts {
                if let Some(node) = index.hit_test_point(*page, pt) {
                    hits.push((node.file_path.clone(), node.line));
                }
            }
        }
        _ => return Ok(Vec::new()),
    }

    Ok(group_hits_to_source_hints(hits))
}

fn group_hits_to_source_hints(hits: Vec<(SafeRelativePath, u32)>) -> Vec<SourceHint> {
    let mut by_file: HashMap<SafeRelativePath, (usize, u32, u32)> = HashMap::new();
    for (path, line) in hits {
        if line == 0 {
            continue;
        }
        by_file
            .entry(path)
            .and_modify(|(count, min_l, max_l)| {
                *count += 1;
                *min_l = (*min_l).min(line);
                *max_l = (*max_l).max(line);
            })
            .or_insert((1, line, line));
    }

    let mut ranked: Vec<(usize, SafeRelativePath, u32, u32)> = by_file
        .into_iter()
        .map(|(path, (count, min_l, max_l))| (count, path, min_l, max_l))
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    ranked
        .into_iter()
        .map(|(_, path, min_l, max_l)| SourceHint {
            path,
            lines: LineSpan::new(min_l, max_l),
            confidence: SourceConfidence::Deterministic,
            resolver: "synctex".to_string(),
            note: None,
        })
        .collect()
}

fn resolve_with_cli_fallback(
    canonical_root: &Path,
    pdf_abs: &Path,
    pdf_dir: &Path,
    selector: &AnchorSelector,
) -> Result<Vec<SourceHint>, ResolverError> {
    let Some(pdf_name) = pdf_abs.file_name().and_then(|n| n.to_str()) else {
        return Ok(Vec::new());
    };

    let (page, pt) = match selector {
        AnchorSelector::PdfText { segments, .. } => {
            let Some(seg) = segments.first() else {
                return Ok(Vec::new());
            };
            let Some(rect) = seg.rects.first() else {
                return Ok(Vec::new());
            };
            let bp = unrotate_norm_rect(rect, &seg.viewport)?.center();
            (seg.page, bp)
        }
        AnchorSelector::SpatialRegion {
            page: Some(page),
            geometry,
            viewport,
            ..
        } => {
            let pts = sample_points_for_geometry(geometry, viewport)?;
            let Some(first) = pts.first().copied() else {
                return Ok(Vec::new());
            };
            (*page, first)
        }
        _ => return Ok(Vec::new()),
    };

    // Pass relative PDF filename with `current_dir = pdf_dir` so Windows `C:` colons
    // never interfere with SyncTeX's `-o page:x:y:file` colon delimiter.
    let target_spec = format!("{page}:{:.2}:{:.2}:{pdf_name}", pt.x, pt.y);
    let Ok(out) = Command::new("synctex")
        .args(["edit", "-o", &target_spec, "-x", "echo %{input}:%{line}"])
        .current_dir(pdf_dir)
        .output()
    else {
        return Ok(Vec::new());
    };

    if !out.status.success() {
        return Ok(Vec::new());
    }

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut hits = Vec::new();
    for line_str in stdout.lines() {
        if let Some((raw_input, line_num_str)) = line_str.trim().rsplit_once(':') {
            if let Ok(line_num) = line_num_str.trim().parse::<u32>() {
                if let Some(rel) = jail_external_or_rel_path(canonical_root, pdf_dir, raw_input) {
                    hits.push((rel, line_num));
                }
            }
        }
    }

    Ok(group_hits_to_source_hints(hits))
}
