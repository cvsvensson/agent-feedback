use std::collections::{BTreeMap, HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, Geometry2D, MediaType, MessageId, NormRect,
    PdfPageHighlight, SafeRelativePath, Sha256Hex, TextQuote, ThreadId, ViewportInfo,
    DEFAULT_QUOTE_CONTEXT_CHARS, MAX_HIGHLIGHT_RECTS,
};
use lopdf::content::Content;
use lopdf::{
    decode_text_string, DecompressError, Dictionary, Document, Encoding, LoadOptions, Object,
    ObjectId, StringFormat,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::ResolverError;
use crate::util::{
    head_chars, normalize_char_stream, normalize_text, score_affix_context, tail_chars,
};

const MAX_PAGE_TREE_DEPTH: usize = 256;
const MAX_GRAPHICS_STACK_DEPTH: usize = 64;
const MAX_NEARBY_TEXT_CHARS: usize = 160;
const MAX_REPLY_DEPTH: usize = 32;
const MAX_AUTHOR_CHARS: usize = 200;
/// Bytes read from one annotation text entry. Every annotation can reference the same large
/// string or stream, so without this bound one PDF could expand to gigabytes of comments.
const MAX_TEXT_ENTRY_BYTES: usize = 16 * 1024;
/// Bytes one PDF may decompress for page text (content streams and font CMaps, each CMap
/// counted with its [`CmapSize::expansion`]), summed over all pages. A text page decompresses
/// to tens of kilobytes, so this covers the text of documents of hundreds of pages; past it,
/// pages are read without text.
const MAX_PAGE_TEXT_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
/// Memory one page's text index may hold; a real page holds a few kilobytes of text.
const MAX_PAGE_TEXT_BYTES: usize = 1024 * 1024;
/// Sum of the [`CmapSize::expansion`]s of one page's fonts. lopdf spends up to a few hundred
/// bytes per unit; a font's CMap usually expands to a few hundred units. Fonts past it are not
/// read.
const MAX_PAGE_CMAP_EXPANSION: usize = 1 << 16;
/// Bytes any one object stream or cross-reference stream may decompress to while a PDF loads;
/// real ones hold kilobytes to a few megabytes. lopdf bounds each stream, not their sum.
const MAX_LOAD_STREAM_BYTES: usize = 8 * 1024 * 1024;

/// Largest PDF whose annotations are imported.
pub const MAX_PDF_BYTES: u64 = 64 * 1024 * 1024;
/// Most annotations examined in one PDF; the rest are ignored.
pub const MAX_ANNOTATIONS_PER_PDF: usize = 2000;

/// Annotation flags (`/F`) that keep an annotation from being shown: Hidden (2) and NoView (32).
const HIDDEN_ANNOT_FLAGS: i64 = 2 | 32;

/// Supported PDF markup annotation `/Subtype` values mapped to feedback threads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PdfAnnotationSubtype {
    Text,
    Highlight,
    Underline,
    StrikeOut,
    Squiggly,
    Square,
    Circle,
    FreeText,
    Ink,
}

impl PdfAnnotationSubtype {
    fn from_pdf_name(name: &[u8]) -> Option<Self> {
        match name {
            b"Text" => Some(Self::Text),
            b"Highlight" => Some(Self::Highlight),
            b"Underline" => Some(Self::Underline),
            b"StrikeOut" => Some(Self::StrikeOut),
            b"Squiggly" => Some(Self::Squiggly),
            b"Square" => Some(Self::Square),
            b"Circle" => Some(Self::Circle),
            b"FreeText" => Some(Self::FreeText),
            b"Ink" => Some(Self::Ink),
            _ => None,
        }
    }

    pub const fn as_pdf_name(self) -> &'static str {
        match self {
            Self::Text => "Text",
            Self::Highlight => "Highlight",
            Self::Underline => "Underline",
            Self::StrikeOut => "StrikeOut",
            Self::Squiggly => "Squiggly",
            Self::Square => "Square",
            Self::Circle => "Circle",
            Self::FreeText => "FreeText",
            Self::Ink => "Ink",
        }
    }

    pub const fn is_text_markup(self) -> bool {
        matches!(
            self,
            Self::Highlight | Self::Underline | Self::StrikeOut | Self::Squiggly
        )
    }
}

/// Native PDF annotation extracted via pure-Rust `lopdf`, ready for idempotent ingestion.
///
/// `thread_id` is derived from the annotation's `/NM` name when it has one, so editing or moving
/// the annotation in a reader keeps its identity; otherwise from its position and text.
#[derive(Debug, Clone, PartialEq)]
pub struct ExtractedPdfAnnotation {
    pub thread_id: ThreadId,
    pub annot_key: Sha256Hex,
    pub subtype: PdfAnnotationSubtype,
    pub page: u32,
    /// The annotation's `/T` entry.
    pub author: Option<String>,
    /// The annotation's text followed by the reader replies (`/IRT`) to it, in file order.
    pub comments: Vec<String>,
    pub anchor: ArtifactAnchor,
}

impl ExtractedPdfAnnotation {
    /// Deterministic id of the `index`-th imported comment.
    pub fn message_id(&self, index: usize) -> MessageId {
        let input = if index == 0 {
            format!("pdf-annot-msg:{}", self.annot_key.as_str())
        } else {
            format!("pdf-annot-msg:{}:{index}", self.annot_key.as_str())
        };
        MessageId::from_uuid(uuid_v5_from_hash_input(&input))
    }
}

/// A shown, supported annotation that is not a reply, found in the first pass.
struct TopAnnotation<'a> {
    object_id: Option<ObjectId>,
    page_num: u32,
    page_id: ObjectId,
    dict: &'a Dictionary,
    subtype: PdfAnnotationSubtype,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct PdfBox {
    llx: f64,
    lly: f64,
    urx: f64,
    ury: f64,
}

impl PdfBox {
    const fn default_letter() -> Self {
        Self {
            llx: 0.0,
            lly: 0.0,
            urx: 612.0,
            ury: 792.0,
        }
    }

    fn normalized(x1: f64, y1: f64, x2: f64, y2: f64) -> Option<Self> {
        if !x1.is_finite() || !y1.is_finite() || !x2.is_finite() || !y2.is_finite() {
            return None;
        }
        Some(Self {
            llx: x1.min(x2),
            lly: y1.min(y2),
            urx: x1.max(x2),
            ury: y1.max(y2),
        })
    }

    fn width(self) -> f64 {
        self.urx - self.llx
    }

    fn height(self) -> f64 {
        self.ury - self.lly
    }

    fn is_non_empty_area(self) -> bool {
        self.width() > 0.0 && self.height() > 0.0
    }

    fn intersect(self, other: Self) -> Option<Self> {
        let llx = self.llx.max(other.llx);
        let lly = self.lly.max(other.lly);
        let urx = self.urx.min(other.urx);
        let ury = self.ury.min(other.ury);
        let candidate = Self { llx, lly, urx, ury };
        candidate.is_non_empty_area().then_some(candidate)
    }

    fn expand(self, pad_x: f64, pad_y: f64) -> Self {
        Self {
            llx: self.llx - pad_x,
            lly: self.lly - pad_y,
            urx: self.urx + pad_x,
            ury: self.ury + pad_y,
        }
    }

    fn overlaps(self, other: Self, tol: f64) -> bool {
        self.urx >= other.llx - tol
            && self.llx <= other.urx + tol
            && self.ury >= other.lly - tol
            && self.lly <= other.ury + tol
    }

    fn center(self) -> (f64, f64) {
        (0.5 * (self.llx + self.urx), 0.5 * (self.lly + self.ury))
    }
}

#[derive(Debug, Clone)]
struct PositionedTextRun {
    text: String,
    bbox: PdfBox,
    page_offset_start: usize,
    page_offset_end: usize,
}

#[derive(Debug, Clone)]
struct PageTextIndex {
    full_text: String,
    runs: Vec<PositionedTextRun>,
}

/// Extracts all commented markup annotations from in-memory PDF bytes.
///
/// Hostile input fails this one call: PDFs over [`MAX_PDF_BYTES`] and parser panics become
/// errors, and at most [`MAX_ANNOTATIONS_PER_PDF`] annotations are examined.
pub fn extract_pdf_annotations_from_bytes(
    pdf_rel_path: &SafeRelativePath,
    bytes: &[u8],
) -> Result<Vec<ExtractedPdfAnnotation>, ResolverError> {
    let parse_error = |message: String| ResolverError::Parse {
        path: pdf_rel_path.to_string(),
        message,
    };
    if bytes.len() as u64 > MAX_PDF_BYTES {
        return Err(parse_error(format!(
            "PDF is larger than {MAX_PDF_BYTES} bytes; annotations are not imported"
        )));
    }
    catch_unwind(AssertUnwindSafe(|| {
        extract_annotations(pdf_rel_path, bytes)
    }))
    .unwrap_or_else(|_| Err(parse_error("the PDF parser panicked".to_string())))
}

fn load_pdf(bytes: &[u8]) -> lopdf::Result<Document> {
    Document::load_mem_with_options(
        bytes,
        LoadOptions {
            max_decompressed_size: Some(MAX_LOAD_STREAM_BYTES),
            ..LoadOptions::default()
        },
    )
}

fn extract_annotations(
    pdf_rel_path: &SafeRelativePath,
    bytes: &[u8],
) -> Result<Vec<ExtractedPdfAnnotation>, ResolverError> {
    let doc = load_pdf(bytes).map_err(|err| ResolverError::Parse {
        path: pdf_rel_path.to_string(),
        message: format!("failed to parse PDF: {err}"),
    })?;

    if doc.is_encrypted() {
        return Err(ResolverError::Parse {
            path: pdf_rel_path.to_string(),
            message: "encrypted PDFs are not supported for annotation extraction".to_string(),
        });
    }

    // Pass 1: shown annotations, split into thread roots and reader replies (`/IRT`).
    let mut tops: Vec<TopAnnotation<'_>> = Vec::new();
    let mut reply_parent: HashMap<ObjectId, ObjectId> = HashMap::new();
    let mut replies: Vec<(ObjectId, String)> = Vec::new();
    let mut examined = 0usize;
    'pages: for (page_num, page_id) in doc.get_pages() {
        if page_num == 0 {
            continue;
        }
        let Ok(page_dict) = doc.get_dictionary(page_id) else {
            continue;
        };
        for (object_id, annot) in page_annotations(&doc, page_dict) {
            examined += 1;
            if examined > MAX_ANNOTATIONS_PER_PDF {
                break 'pages;
            }
            if is_hidden(&doc, annot) || annot.has(b"StateModel") {
                continue;
            }
            if let Ok(parent) = annot.get(b"IRT").and_then(Object::as_reference) {
                if let Some(id) = object_id {
                    reply_parent.insert(id, parent);
                }
                let grouped = annot
                    .get(b"RT")
                    .and_then(Object::as_name)
                    .is_ok_and(|rt| rt == b"Group");
                if !grouped {
                    if let Some(body) = extract_annot_comment(&doc, annot) {
                        replies.push((parent, body));
                    }
                }
                continue;
            }
            let Some(subtype) = parse_annot_subtype(&doc, annot) else {
                continue;
            };
            tops.push(TopAnnotation {
                object_id,
                page_num,
                page_id,
                dict: annot,
                subtype,
            });
        }
    }

    let mut replies_by_root: HashMap<ObjectId, Vec<String>> = HashMap::new();
    for (parent, body) in replies {
        let mut root = parent;
        for _ in 0..MAX_REPLY_DEPTH {
            match reply_parent.get(&root) {
                Some(next) => root = *next,
                None => break,
            }
        }
        replies_by_root.entry(root).or_default().push(body);
    }

    // Pass 2: one thread per root annotation that has any text.
    let pdf_sha256 = Sha256Hex::hash_bytes(bytes);
    // `tops` are in page order, so only the current page's text needs to be kept.
    let mut page_text: Option<(ObjectId, PageTextIndex)> = None;
    let mut decompress_budget = MAX_PAGE_TEXT_DECOMPRESSED_BYTES;
    let mut seen_ids: HashSet<ThreadId> = HashSet::new();
    let mut extracted = Vec::new();

    for top in tops {
        let annot = top.dict;
        let comments: Vec<String> = extract_annot_comment(&doc, annot)
            .into_iter()
            .chain(
                top.object_id
                    .and_then(|id| replies_by_root.remove(&id))
                    .unwrap_or_default(),
            )
            .collect();
        let Some(first_comment) = comments.first() else {
            continue;
        };

        let Ok(page_dict) = doc.get_dictionary(top.page_id) else {
            continue;
        };
        let effective_box = resolve_effective_page_box(&doc, page_dict);
        let rotation_deg = resolve_page_rotation(&doc, page_dict);
        let viewport = viewport_for_page(effective_box, rotation_deg);

        let raw_pdf_rect = extract_annot_pdf_rect(&doc, annot);
        let mut quad_boxes = if top.subtype.is_text_markup() {
            extract_annot_quad_boxes(&doc, annot)
        } else {
            Vec::new()
        };
        if quad_boxes.is_empty() {
            let Some(rect_box) = raw_pdf_rect else {
                continue;
            };
            quad_boxes.push(rect_box);
        }

        let norm_rects: Vec<NormRect> = quad_boxes
            .iter()
            .filter_map(|pdf_box| pdf_rect_to_norm_rect(*pdf_box, effective_box, rotation_deg))
            .collect();
        if norm_rects.is_empty() {
            continue;
        }

        let union_norm_rect = match raw_pdf_rect
            .and_then(|r| pdf_rect_to_norm_rect(r, effective_box, rotation_deg))
        {
            Some(r) => r,
            None => union_norm_rects(&norm_rects),
        };

        let nm = extract_optional_text_key(&doc, annot, b"NM")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let rect_identity = || {
            derive_deterministic_identity(
                pdf_rel_path,
                top.page_num,
                top.subtype,
                None,
                &union_norm_rect,
                first_comment,
            )
        };
        let mut identity = match nm.as_deref() {
            Some(name) => derive_deterministic_identity(
                pdf_rel_path,
                top.page_num,
                top.subtype,
                Some(name),
                &union_norm_rect,
                first_comment,
            ),
            None => rect_identity(),
        };
        if seen_ids.contains(&identity.1) {
            identity = rect_identity();
        }
        let (annot_key, thread_id) = identity;
        if !seen_ids.insert(thread_id) {
            continue;
        }

        if page_text.as_ref().is_some_and(|(id, _)| *id != top.page_id) {
            page_text = None;
        }
        let (_, page_text) = page_text.get_or_insert_with(|| {
            (
                top.page_id,
                build_page_text_index(&doc, top.page_id, &mut decompress_budget),
            )
        });

        let selector = build_selector(
            top.subtype,
            top.page_num,
            viewport,
            &quad_boxes,
            norm_rects,
            union_norm_rect,
            page_text,
        );

        let anchor = ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: pdf_rel_path.clone(),
                media_type: MediaType::Pdf,
                sha256: Some(pdf_sha256.clone()),
                git_head_oid: None,
            },
            selector,
        };

        if anchor.validate().is_err() {
            continue;
        }

        let author = extract_optional_text_key(&doc, annot, b"T")
            .map(|t| head_chars(t.trim(), MAX_AUTHOR_CHARS).to_string())
            .filter(|t| !t.is_empty());

        extracted.push(ExtractedPdfAnnotation {
            thread_id,
            annot_key,
            subtype: top.subtype,
            page: top.page_num,
            author,
            comments,
            anchor,
        });
    }

    Ok(extracted)
}

/// The page's `/Annots` entries with their object ids (direct dictionaries have none).
fn page_annotations<'a>(
    doc: &'a Document,
    page_dict: &'a Dictionary,
) -> Vec<(Option<ObjectId>, &'a Dictionary)> {
    let Some(entries) = page_dict
        .get(b"Annots")
        .ok()
        .and_then(|obj| doc.dereference(obj).ok())
        .and_then(|(_, resolved)| resolved.as_array().ok())
    else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|entry| match entry {
            Object::Reference(id) => doc.get_dictionary(*id).ok().map(|dict| (Some(*id), dict)),
            Object::Dictionary(dict) => Some((None, dict)),
            _ => None,
        })
        .collect()
}

fn is_hidden(doc: &Document, annot: &Dictionary) -> bool {
    annot
        .get(b"F")
        .ok()
        .and_then(|obj| doc.dereference(obj).ok())
        .and_then(|(_, resolved)| resolved.as_i64().ok())
        .is_some_and(|flags| flags & HIDDEN_ANNOT_FLAGS != 0)
}
fn build_selector(
    subtype: PdfAnnotationSubtype,
    page: u32,
    viewport: ViewportInfo,
    pdf_boxes: &[PdfBox],
    norm_rects: Vec<NormRect>,
    union_norm_rect: NormRect,
    page_text: &PageTextIndex,
) -> AnchorSelector {
    if subtype.is_text_markup() {
        if let Some(quote) = extract_quote_for_boxes(page_text, pdf_boxes) {
            return AnchorSelector::PdfText {
                segments: vec![PdfPageHighlight {
                    page,
                    viewport,
                    rects: norm_rects,
                }],
                quote,
                outline_path: Vec::new(),
            };
        }
    }

    let nearby_text = extract_nearby_text(page_text, pdf_boxes);
    AnchorSelector::SpatialRegion {
        page: Some(page),
        diff_side: None,
        geometry: Geometry2D::Rect {
            x: union_norm_rect.x,
            y: union_norm_rect.y,
            w: union_norm_rect.w,
            h: union_norm_rect.h,
        },
        viewport,
        snapshot: None,
        context_snapshot: None,
        nearby_text,
        outline_path: Vec::new(),
    }
}

fn derive_deterministic_identity(
    pdf_rel_path: &SafeRelativePath,
    page: u32,
    subtype: PdfAnnotationSubtype,
    nm: Option<&str>,
    rect: &NormRect,
    contents_trimmed: &str,
) -> (Sha256Hex, ThreadId) {
    let key_material = match nm {
        Some(unique_name) => format!("pdf-annot:name\0{}\0{unique_name}", pdf_rel_path.as_str()),
        None => {
            let qx = quantize_unit(rect.x);
            let qy = quantize_unit(rect.y);
            let qw = quantize_unit(rect.w);
            let qh = quantize_unit(rect.h);
            format!(
                "pdf-annot:rect\0{}\0{}\0{}\0{qx},{qy},{qw},{qh}\0{}",
                pdf_rel_path.as_str(),
                page,
                subtype.as_pdf_name(),
                contents_trimmed
            )
        }
    };

    let annot_key = Sha256Hex::hash_bytes(key_material.as_bytes());
    let thread_id = ThreadId::from_uuid(uuid_v5_from_hash_input(&format!(
        "pdf-annot:{}",
        annot_key.as_str()
    )));

    (annot_key, thread_id)
}

fn quantize_unit(v: f64) -> u32 {
    (v.clamp(0.0, 1.0) * 10_000.0).round() as u32
}

fn uuid_v5_from_hash_input(input: &str) -> Uuid {
    let digest = Sha256::digest(input.as_bytes());
    let mut bytes: [u8; 16] = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    // Set RFC 4122 version 5 (name-based SHA) and variant 1 bits.
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

fn parse_annot_subtype(doc: &Document, annot: &Dictionary) -> Option<PdfAnnotationSubtype> {
    let obj = annot.get(b"Subtype").ok()?;
    let (_, resolved) = doc.dereference(obj).ok()?;
    let name = resolved.as_name().ok()?;
    PdfAnnotationSubtype::from_pdf_name(name)
}

fn extract_annot_comment(doc: &Document, annot: &Dictionary) -> Option<String> {
    if let Some(contents) = extract_optional_text_key(doc, annot, b"Contents") {
        let trimmed = contents.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }

    if let Some(rich_contents) = extract_optional_text_key(doc, annot, b"RC") {
        let stripped = strip_xml_tags(&rich_contents);
        let trimmed = stripped.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }

    if let Some(subj) = extract_optional_text_key(doc, annot, b"Subj") {
        let trimmed = subj.trim();
        if !trimmed.is_empty() && !is_generic_viewer_subject(trimmed) {
            return Some(trimmed.to_string());
        }
    }

    None
}

fn is_generic_viewer_subject(subj: &str) -> bool {
    matches!(
        subj.to_ascii_lowercase().as_str(),
        "highlight"
            | "underline"
            | "strikeout"
            | "squiggly"
            | "text"
            | "sticky note"
            | "note"
            | "freetext"
            | "free text"
            | "typewriter"
            | "text box"
            | "textbox"
            | "callout"
            | "square"
            | "rectangle"
            | "circle"
            | "oval"
            | "ink"
            | "pencil"
            | "comment"
            | "drawing"
    )
}

fn extract_optional_text_key(doc: &Document, dict: &Dictionary, key: &[u8]) -> Option<String> {
    let obj = dict.get(key).ok()?;
    decode_pdf_text_object(doc, obj)
}

fn decode_pdf_text_object(doc: &Document, obj: &Object) -> Option<String> {
    let (_, resolved) = doc.dereference(obj).ok()?;
    let owned_bytes: Vec<u8>;
    let bytes: &[u8] = match resolved {
        Object::String(b, _) => b.as_slice(),
        Object::Stream(stream) => {
            owned_bytes = stream
                .decompressed_content_with_limit(MAX_TEXT_ENTRY_BYTES)
                .ok()?;
            &owned_bytes
        }
        _ => return None,
    };

    decode_pdf_text_bytes(bounded_text_bytes(bytes))
}

/// At most [`MAX_TEXT_ENTRY_BYTES`] of `bytes`, without cutting a UTF-8 character in two.
fn bounded_text_bytes(bytes: &[u8]) -> &[u8] {
    let Some(head) = bytes.get(..MAX_TEXT_ENTRY_BYTES) else {
        return bytes;
    };
    match std::str::from_utf8(head) {
        Err(err) if err.error_len().is_none() => &head[..err.valid_up_to()],
        _ => head,
    }
}

fn decode_pdf_text_bytes(bytes: &[u8]) -> Option<String> {
    let decoded = if bytes.starts_with(b"\xFE\xFF") {
        let units: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&c| u16::from_be_bytes(c))
            .collect();
        String::from_utf16_lossy(&units)
    } else if bytes.starts_with(b"\xEF\xBB\xBF") {
        String::from_utf8_lossy(&bytes[3..]).into_owned()
    } else if bytes.is_ascii() {
        String::from_utf8_lossy(bytes).into_owned()
    } else if let Ok(utf8) = std::str::from_utf8(bytes) {
        utf8.to_owned()
    } else {
        decode_text_string(&Object::String(bytes.to_vec(), StringFormat::Literal)).ok()?
    };

    let cleaned = decoded
        .replace('\0', "")
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    Some(cleaned)
}

fn strip_xml_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    let mut tag_buf = String::new();

    for ch in raw.chars() {
        if in_tag {
            if ch == '>' {
                in_tag = false;
                let tag_lower = tag_buf.trim().to_ascii_lowercase();
                if (tag_lower.starts_with("/p")
                    || tag_lower.starts_with("br")
                    || tag_lower.starts_with("/div")
                    || tag_lower.starts_with("/li"))
                    && !out.ends_with('\n')
                    && !out.is_empty()
                {
                    out.push('\n');
                }
                tag_buf.clear();
            } else if tag_buf.len() < 64 {
                tag_buf.push(ch);
            }
        } else if ch == '<' {
            in_tag = true;
            tag_buf.clear();
        } else {
            out.push(ch);
        }
    }

    let unescaped = decode_xml_entities(&out);
    unescaped
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        if let Some(semi_idx) = after_amp.find(';') {
            let entity = &after_amp[..semi_idx];
            if entity.len() <= 16 {
                if let Some(ch) = resolve_xml_entity(entity) {
                    out.push(ch);
                    rest = &after_amp[semi_idx + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after_amp;
    }
    out.push_str(rest);
    out
}

fn resolve_xml_entity(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some(' '),
        _ => {
            let num = entity.strip_prefix('#')?;
            let code = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
                u32::from_str_radix(hex, 16).ok()?
            } else {
                num.parse::<u32>().ok()?
            };
            char::from_u32(code)
        }
    }
}

fn get_inherited_page_attr<'a>(
    doc: &'a Document,
    page_dict: &'a Dictionary,
    key: &[u8],
) -> Option<&'a Object> {
    let mut current = page_dict;
    let mut seen: HashSet<ObjectId> = HashSet::new();

    for _ in 0..MAX_PAGE_TREE_DEPTH {
        if let Ok(obj) = current.get(key) {
            if let Ok((_, resolved)) = doc.dereference(obj) {
                return Some(resolved);
            }
        }
        let Ok(parent_id) = current.get(b"Parent").and_then(Object::as_reference) else {
            break;
        };
        if !seen.insert(parent_id) {
            break;
        }
        let Ok(parent_dict) = doc.get_dictionary(parent_id) else {
            break;
        };
        current = parent_dict;
    }

    None
}

fn resolve_effective_page_box(doc: &Document, page_dict: &Dictionary) -> PdfBox {
    let media_box = get_inherited_page_attr(doc, page_dict, b"MediaBox")
        .and_then(|obj| parse_pdf_box(doc, obj))
        .filter(|b| b.is_non_empty_area())
        .unwrap_or_else(PdfBox::default_letter);

    get_inherited_page_attr(doc, page_dict, b"CropBox")
        .and_then(|obj| parse_pdf_box(doc, obj))
        .and_then(|crop| media_box.intersect(crop))
        .unwrap_or(media_box)
}

fn resolve_page_rotation(doc: &Document, page_dict: &Dictionary) -> u16 {
    let Some(obj) = get_inherited_page_attr(doc, page_dict, b"Rotate") else {
        return 0;
    };
    let deg = match obj {
        Object::Integer(i) => *i,
        Object::Real(f) if f.is_finite() => f.round() as i64,
        _ => return 0,
    };
    match deg.rem_euclid(360) {
        90 => 90,
        180 => 180,
        270 => 270,
        _ => 0,
    }
}

fn viewport_for_page(effective_box: PdfBox, rotation_deg: u16) -> ViewportInfo {
    let unrot_w = effective_box.width();
    let unrot_h = effective_box.height();
    let (width, height) = match rotation_deg {
        90 | 270 => (unrot_h, unrot_w),
        _ => (unrot_w, unrot_h),
    };
    ViewportInfo {
        width,
        height,
        rotation_deg,
        view_box: None,
    }
}

fn parse_pdf_number(doc: &Document, obj: &Object) -> Option<f64> {
    let (_, resolved) = doc.dereference(obj).ok()?;
    match resolved {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(f) if f.is_finite() => Some(f64::from(*f)),
        _ => None,
    }
}

fn parse_pdf_box(doc: &Document, obj: &Object) -> Option<PdfBox> {
    let (_, resolved) = doc.dereference(obj).ok()?;
    let arr = resolved.as_array().ok()?;
    if arr.len() < 4 {
        return None;
    }
    let x1 = parse_pdf_number(doc, &arr[0])?;
    let y1 = parse_pdf_number(doc, &arr[1])?;
    let x2 = parse_pdf_number(doc, &arr[2])?;
    let y2 = parse_pdf_number(doc, &arr[3])?;
    PdfBox::normalized(x1, y1, x2, y2)
}

fn extract_annot_pdf_rect(doc: &Document, annot: &Dictionary) -> Option<PdfBox> {
    if let Ok(rect_obj) = annot.get(b"Rect") {
        if let Some(b) = parse_pdf_box(doc, rect_obj) {
            return Some(b);
        }
    }
    // Fallback for Ink annotations missing `/Rect` but carrying `/InkList`.
    let ink_obj = annot.get(b"InkList").ok()?;
    let (_, resolved) = doc.dereference(ink_obj).ok()?;
    let strokes = resolved.as_array().ok()?;
    let mut x_min = f64::INFINITY;
    let mut y_min = f64::INFINITY;
    let mut x_max = f64::NEG_INFINITY;
    let mut y_max = f64::NEG_INFINITY;
    let mut any = false;
    for stroke in strokes {
        let Ok((_, stroke_res)) = doc.dereference(stroke) else {
            continue;
        };
        let Ok(coords) = stroke_res.as_array() else {
            continue;
        };
        for pair in coords.as_chunks::<2>().0 {
            if let (Some(x), Some(y)) = (
                parse_pdf_number(doc, &pair[0]),
                parse_pdf_number(doc, &pair[1]),
            ) {
                x_min = x_min.min(x);
                y_min = y_min.min(y);
                x_max = x_max.max(x);
                y_max = y_max.max(y);
                any = true;
            }
        }
    }
    if any {
        PdfBox::normalized(x_min, y_min, x_max, y_max)
    } else {
        None
    }
}

fn extract_annot_quad_boxes(doc: &Document, annot: &Dictionary) -> Vec<PdfBox> {
    let Ok(quad_obj) = annot.get(b"QuadPoints") else {
        return Vec::new();
    };
    let Ok((_, resolved)) = doc.dereference(quad_obj) else {
        return Vec::new();
    };
    let Ok(arr) = resolved.as_array() else {
        return Vec::new();
    };

    let mut boxes = Vec::new();
    for quad in arr.as_chunks::<8>().0.iter().take(MAX_HIGHLIGHT_RECTS) {
        let mut xs = [0.0f64; 4];
        let mut ys = [0.0f64; 4];
        let mut valid = true;
        for i in 0..4 {
            match (
                parse_pdf_number(doc, &quad[2 * i]),
                parse_pdf_number(doc, &quad[2 * i + 1]),
            ) {
                (Some(x), Some(y)) => {
                    xs[i] = x;
                    ys[i] = y;
                }
                _ => {
                    valid = false;
                    break;
                }
            }
        }
        if !valid {
            continue;
        }
        let llx = xs.into_iter().fold(f64::INFINITY, f64::min);
        let urx = xs.into_iter().fold(f64::NEG_INFINITY, f64::max);
        let lly = ys.into_iter().fold(f64::INFINITY, f64::min);
        let ury = ys.into_iter().fold(f64::NEG_INFINITY, f64::max);
        if let Some(b) = PdfBox::normalized(llx, lly, urx, ury) {
            if b.is_non_empty_area() {
                boxes.push(b);
            }
        }
    }
    boxes
}

fn pdf_point_to_visual_norm(
    px: f64,
    py: f64,
    effective_box: PdfBox,
    rotation_deg: u16,
) -> (f64, f64) {
    let pw = effective_box.width();
    let ph = effective_box.height();
    let ux = ((px - effective_box.llx) / pw).clamp(0.0, 1.0);
    let uy = ((effective_box.ury - py) / ph).clamp(0.0, 1.0);
    match rotation_deg {
        90 => (1.0 - uy, ux),
        180 => (1.0 - ux, 1.0 - uy),
        270 => (uy, 1.0 - ux),
        _ => (ux, uy),
    }
}

fn pdf_rect_to_norm_rect(
    rect_bl: PdfBox,
    effective_box: PdfBox,
    rotation_deg: u16,
) -> Option<NormRect> {
    let (nx1, ny1) =
        pdf_point_to_visual_norm(rect_bl.llx, rect_bl.lly, effective_box, rotation_deg);
    let (nx2, ny2) =
        pdf_point_to_visual_norm(rect_bl.urx, rect_bl.ury, effective_box, rotation_deg);

    let mut x = nx1.min(nx2).clamp(0.0, 1.0);
    let mut y = ny1.min(ny2).clamp(0.0, 1.0);
    let max_x = nx1.max(nx2).clamp(0.0, 1.0);
    let max_y = ny1.max(ny2).clamp(0.0, 1.0);
    let mut w = (max_x - x).max(0.0);
    let mut h = (max_y - y).max(0.0);

    let vp = viewport_for_page(effective_box, rotation_deg);
    let min_w = (12.0 / vp.width).clamp(1e-5, 1.0);
    let min_h = (12.0 / vp.height).clamp(1e-5, 1.0);

    if w < 1e-9 {
        w = min_w;
        if x + w > 1.0 {
            x = (1.0 - w).max(0.0);
        }
    }
    if h < 1e-9 {
        h = min_h;
        if y + h > 1.0 {
            y = (1.0 - h).max(0.0);
        }
    }

    w = w.min(1.0 - x);
    h = h.min(1.0 - y);
    let rect = NormRect { x, y, w, h };
    rect.validate().ok()?;
    Some(rect)
}

fn union_norm_rects(rects: &[NormRect]) -> NormRect {
    let mut x_min = f64::INFINITY;
    let mut y_min = f64::INFINITY;
    let mut x_max = f64::NEG_INFINITY;
    let mut y_max = f64::NEG_INFINITY;
    for r in rects {
        x_min = x_min.min(r.x);
        y_min = y_min.min(r.y);
        x_max = x_max.max(r.x + r.w);
        y_max = y_max.max(r.y + r.h);
    }
    let x = x_min.clamp(0.0, 1.0);
    let y = y_min.clamp(0.0, 1.0);
    let w = (x_max - x).clamp(1e-6, 1.0 - x);
    let h = (y_max - y).clamp(1e-6, 1.0 - y);
    NormRect { x, y, w, h }
}

// ============================================================================
// Positioned Page Text Extraction (for PdfText quotes and nearby_text)
// ============================================================================

const IDENTITY_MATRIX: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

fn mul_matrix(a: [f64; 6], b: [f64; 6]) -> [f64; 6] {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

fn transform_origin(m: [f64; 6]) -> (f64, f64) {
    (m[4], m[5])
}

/// Orders runs top to bottom, and left to right within a line: runs whose centres lie within
/// 4pt below the line's first run. A "within 4pt" comparator is not transitive, which `sort_by`
/// may reject with a panic, so lines are formed after a plain sort by height.
fn sort_reading_order(runs: &mut [PositionedTextRun]) {
    runs.sort_by(|a, b| b.bbox.center().1.total_cmp(&a.bbox.center().1));
    let mut start = 0;
    while start < runs.len() {
        let line_y = runs[start].bbox.center().1;
        let len = runs[start..]
            .iter()
            .take_while(|r| line_y - r.bbox.center().1 <= 4.0)
            .count();
        runs[start..start + len].sort_by(|a, b| a.bbox.llx.total_cmp(&b.bbox.llx));
        start += len;
    }
}

/// The page's text, decompressing at most `budget` bytes and charging what it decompresses.
/// Empty when the budget runs out or the page holds more than [`MAX_PAGE_TEXT_BYTES`].
fn build_page_text_index(doc: &Document, page_id: ObjectId, budget: &mut usize) -> PageTextIndex {
    let mut runs = extract_raw_text_runs(doc, page_id, budget);
    if runs.is_empty() {
        return PageTextIndex {
            full_text: String::new(),
            runs,
        };
    }

    sort_reading_order(&mut runs);

    let mut full_text = String::new();
    for run in &mut runs {
        if !full_text.is_empty() && !full_text.ends_with(char::is_whitespace) {
            full_text.push(' ');
        }
        run.page_offset_start = full_text.len();
        full_text.push_str(&run.text);
        run.page_offset_end = full_text.len();
    }

    PageTextIndex { full_text, runs }
}

struct FontText<'a> {
    encoding: Encoding<'a>,
    /// Most UTF-16 units the encoding decodes one byte of a string to.
    units_per_byte: usize,
}

/// The font's encoding, charging its `/ToUnicode` CMap and the CMap's [`CmapSize::expansion`]
/// to `budget`, and the expansion to `cmap_allowance`. `None` when the font's text is not read.
fn font_text<'a>(
    doc: &'a Document,
    font: &'a Dictionary,
    budget: &mut usize,
    cmap_allowance: &mut usize,
) -> Option<FontText<'a>> {
    // lopdf does not report how much it decompressed, so the CMap is decoded once to measure it
    // and lopdf is held to exactly that size.
    let mut cmap_len = 0;
    let mut units_per_byte = 1;
    if let Ok(stream) = font
        .get_deref(b"ToUnicode", doc)
        .and_then(Object::as_stream)
    {
        match stream.get_plain_content_with_limit(*budget) {
            Ok(cmap) => {
                let size = cmap_size(&cmap)?;
                let charge = cmap.len().saturating_add(size.expansion);
                if size.expansion > *cmap_allowance || charge > *budget {
                    return None;
                }
                *cmap_allowance -= size.expansion;
                *budget -= charge;
                cmap_len = cmap.len();
                units_per_byte = size.max_units;
            }
            Err(lopdf::Error::Decompress(DecompressError::MemoryLimitExceeded { .. })) => {
                *budget = 0;
                return None;
            }
            Err(_) => {}
        }
    }
    let encoding = font.get_font_encoding_with_limit(doc, cmap_len).ok()?;
    Some(FontText {
        encoding,
        units_per_byte,
    })
}

struct CmapSize {
    /// UTF-16 units in the map lopdf builds from the CMap: one entry per code of each mapping,
    /// holding its whole destination.
    expansion: usize,
    /// Most UTF-16 units one code maps to.
    max_units: usize,
}

/// The size of a ToUnicode CMap's `bfchar` and `bfrange` mappings once lopdf parses them.
/// `None` when a mapping section does not read as such mappings.
fn cmap_size(cmap: &[u8]) -> Option<CmapSize> {
    let mut size = CmapSize {
        expansion: 0,
        max_units: 1,
    };
    for (begin, is_range) in [(&b"beginbfchar"[..], false), (&b"beginbfrange"[..], true)] {
        let mut from = 0;
        while let Some(at) = find_bytes(&cmap[from..], begin) {
            from += at + begin.len();
            let mut tokens = CmapTokens {
                rest: &cmap[from..],
                last_units: 0,
            };
            loop {
                let lo = match tokens.next()? {
                    CmapToken::Code(code) => code?,
                    CmapToken::End => break,
                    _ => return None,
                };
                let hi = match is_range {
                    true => match tokens.next()? {
                        CmapToken::Code(code) => code?,
                        _ => return None,
                    },
                    false => lo,
                };
                let width = usize::try_from(hi.checked_sub(lo)? + 1).ok()?;
                let mut units = 0usize;
                let mut add_dst = |dst_units: usize| {
                    size.max_units = size.max_units.max(dst_units);
                    units = units.saturating_add(dst_units);
                };
                match tokens.next()? {
                    CmapToken::Code(_) => add_dst(tokens.last_units),
                    CmapToken::Open if is_range => loop {
                        match tokens.next()? {
                            CmapToken::Code(_) => add_dst(tokens.last_units),
                            CmapToken::Close => break,
                            _ => return None,
                        }
                    },
                    _ => return None,
                }
                size.expansion = size.expansion.saturating_add(width.saturating_mul(units));
            }
            // A tag in a comment of the section just read starts no section.
            from = cmap.len() - tokens.rest.len();
        }
    }
    Some(size)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

enum CmapToken {
    /// A hex string, with its value when it has at most eight digits.
    Code(Option<u64>),
    Open,
    Close,
    /// Any word, such as the `endbfchar` that closes a section.
    End,
}

struct CmapTokens<'a> {
    rest: &'a [u8],
    /// UTF-16 units in the last hex string read.
    last_units: usize,
}

impl CmapTokens<'_> {
    fn next(&mut self) -> Option<CmapToken> {
        self.skip_space_and_comments();
        let token = match *self.rest.first()? {
            b'<' => {
                // lopdf allows comments, which may hold `>`, between the units of a destination.
                self.rest = &self.rest[1..];
                let (mut digits, mut value) = (0usize, 0u64);
                loop {
                    self.skip_space_and_comments();
                    let (&b, rest) = self.rest.split_first()?;
                    self.rest = rest;
                    if b == b'>' {
                        break;
                    }
                    let digit = char::from(b).to_digit(16)?;
                    digits += 1;
                    value = value.wrapping_mul(16) + u64::from(digit);
                }
                self.last_units = digits.div_ceil(4).max(1);
                return Some(CmapToken::Code((digits <= 8).then_some(value)));
            }
            b'[' => CmapToken::Open,
            b']' => CmapToken::Close,
            _ => CmapToken::End,
        };
        self.rest = &self.rest[1..];
        Some(token)
    }

    fn skip_space_and_comments(&mut self) {
        loop {
            self.rest = self.rest.trim_ascii_start();
            let Some(comment) = self.rest.strip_prefix(b"%") else {
                return;
            };
            let eol = comment.iter().position(|&b| b == b'\n' || b == b'\r');
            self.rest = &comment[eol.unwrap_or(comment.len())..];
        }
    }
}

fn extract_raw_text_runs(
    doc: &Document,
    page_id: ObjectId,
    budget: &mut usize,
) -> Vec<PositionedTextRun> {
    let Ok(fonts) = doc.get_page_fonts(page_id) else {
        return Vec::new();
    };
    let mut cmap_allowance = MAX_PAGE_CMAP_EXPANSION;
    let fonts: BTreeMap<Vec<u8>, FontText<'_>> = fonts
        .into_iter()
        .filter_map(|(name, font)| {
            font_text(doc, font, budget, &mut cmap_allowance).map(|text| (name, text))
        })
        .collect();

    // A failed decompression has spent the rest of the budget.
    let Ok(content_data) = doc.get_page_content_with_limit(page_id, *budget) else {
        *budget = 0;
        return Vec::new();
    };
    *budget = budget.saturating_sub(content_data.len());

    let mut runs = Vec::new();
    let mut held_bytes = 0usize;
    let mut ctm_stack: Vec<[f64; 6]> = Vec::new();
    let mut ctm = IDENTITY_MATRIX;
    let mut tm = IDENTITY_MATRIX;
    let mut lm = IDENTITY_MATRIX;
    let mut leading = 0.0f64;
    let mut font_size = 12.0f64;
    let mut current_font: Option<&FontText<'_>> = None;

    // Decoded one operation at a time: a whole decoded stream takes up to hundreds of times its
    // size in memory.
    for op in Content::decode_iter(&content_data) {
        let Ok(op) = op else {
            return Vec::new();
        };
        match op.operator.as_str() {
            "q" => {
                if ctm_stack.len() < MAX_GRAPHICS_STACK_DEPTH {
                    ctm_stack.push(ctm);
                }
            }
            "Q" => {
                if let Some(prev) = ctm_stack.pop() {
                    ctm = prev;
                }
            }
            "cm" => {
                if let Some(m) = parse_op_matrix(&op.operands) {
                    ctm = mul_matrix(m, ctm);
                }
            }
            "BT" => {
                tm = IDENTITY_MATRIX;
                lm = IDENTITY_MATRIX;
            }
            "ET" => {
                tm = IDENTITY_MATRIX;
                lm = IDENTITY_MATRIX;
            }
            "Tf" => {
                if let Some(Ok(font_name)) = op.operands.first().map(Object::as_name) {
                    current_font = fonts.get(font_name);
                }
                if let Some(sz) = op.operands.get(1).and_then(op_as_f64) {
                    if sz.abs() > 0.0 {
                        font_size = sz.abs();
                    }
                }
            }
            "TL" => {
                if let Some(tl) = op.operands.first().and_then(op_as_f64) {
                    leading = tl;
                }
            }
            "Tm" => {
                if let Some(m) = parse_op_matrix(&op.operands) {
                    tm = m;
                    lm = m;
                }
            }
            "Td" => {
                if let (Some(tx), Some(ty)) = (
                    op.operands.first().and_then(op_as_f64),
                    op.operands.get(1).and_then(op_as_f64),
                ) {
                    lm = mul_matrix([1.0, 0.0, 0.0, 1.0, tx, ty], lm);
                    tm = lm;
                }
            }
            "TD" => {
                if let (Some(tx), Some(ty)) = (
                    op.operands.first().and_then(op_as_f64),
                    op.operands.get(1).and_then(op_as_f64),
                ) {
                    leading = -ty;
                    lm = mul_matrix([1.0, 0.0, 0.0, 1.0, tx, ty], lm);
                    tm = lm;
                }
            }
            "T*" => {
                lm = mul_matrix([1.0, 0.0, 0.0, 1.0, 0.0, -leading], lm);
                tm = lm;
            }
            "Tj" | "TJ" | "'" | "\"" => {
                if matches!(op.operator.as_str(), "'" | "\"") {
                    lm = mul_matrix([1.0, 0.0, 0.0, 1.0, 0.0, -leading], lm);
                    tm = lm;
                }
                let Some(font) = current_font else {
                    continue;
                };
                let slice = if op.operator == "\"" {
                    op.operands.get(2).map(std::slice::from_ref).unwrap_or(&[])
                } else {
                    &op.operands
                };

                let mut text = String::new();
                if !collect_op_text(&mut text, font, slice, MAX_PAGE_TEXT_BYTES - held_bytes) {
                    return Vec::new();
                }
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }

                let combined = mul_matrix(tm, ctm);
                let (px, py) = transform_origin(combined);
                let eff_height = (font_size * tm[2].hypot(tm[3]) * ctm[2].hypot(ctm[3]))
                    .abs()
                    .max(6.0);
                let eff_x_scale = (font_size * tm[0].hypot(tm[1]) * ctm[0].hypot(ctm[1]))
                    .abs()
                    .max(6.0);
                let char_count = trimmed.chars().count().max(1) as f64;
                let approx_width = (char_count * 0.52 * eff_x_scale).max(eff_x_scale * 0.5);

                if let Some(bbox) = PdfBox::normalized(
                    px,
                    py - 0.25 * eff_height,
                    px + approx_width,
                    py + 0.90 * eff_height,
                ) {
                    // The text is held twice: in the run and in the page's `full_text`.
                    held_bytes += size_of::<PositionedTextRun>() + 2 * trimmed.len();
                    if held_bytes > MAX_PAGE_TEXT_BYTES {
                        return Vec::new();
                    }
                    runs.push(PositionedTextRun {
                        text: trimmed.to_string(),
                        bbox,
                        page_offset_start: 0,
                        page_offset_end: 0,
                    });
                }

                // Advance text matrix horizontally in text space so sequential Tj/TJ ops progress.
                let text_advance = (char_count * 0.52 * font_size).max(0.0);
                tm = mul_matrix([1.0, 0.0, 0.0, 1.0, text_advance, 0.0], tm);
            }
            _ => {}
        }
    }

    runs
}

fn op_as_f64(obj: &Object) -> Option<f64> {
    match obj {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(f) if f.is_finite() => Some(f64::from(*f)),
        _ => None,
    }
}

fn parse_op_matrix(operands: &[Object]) -> Option<[f64; 6]> {
    if operands.len() < 6 {
        return None;
    }
    Some([
        op_as_f64(&operands[0])?,
        op_as_f64(&operands[1])?,
        op_as_f64(&operands[2])?,
        op_as_f64(&operands[3])?,
        op_as_f64(&operands[4])?,
        op_as_f64(&operands[5])?,
    ])
}

/// Appends the text `operands` show to `out`; `false` when it could exceed `max_len` bytes.
fn collect_op_text(
    out: &mut String,
    font: &FontText<'_>,
    operands: &[Object],
    max_len: usize,
) -> bool {
    for operand in operands {
        match operand {
            Object::String(bytes, _) => {
                // A UTF-16 unit takes at most three bytes in UTF-8.
                let most = bytes
                    .len()
                    .saturating_mul(font.units_per_byte)
                    .saturating_mul(3);
                if out.len().saturating_add(most) > max_len {
                    return false;
                }
                let _ = font.encoding.write_to_string(bytes, out);
            }
            Object::Array(arr) => {
                if !collect_op_text(out, font, arr, max_len) {
                    return false;
                }
                if !out.ends_with(' ') && !out.is_empty() {
                    out.push(' ');
                }
            }
            Object::Integer(i) if *i < -100 && !out.ends_with(' ') && !out.is_empty() => {
                out.push(' ');
            }
            Object::Real(f) if *f < -100.0 && !out.ends_with(' ') && !out.is_empty() => {
                out.push(' ');
            }
            _ => {}
        }
    }
    true
}

fn extract_quote_for_boxes(page_text: &PageTextIndex, pdf_boxes: &[PdfBox]) -> Option<TextQuote> {
    if page_text.runs.is_empty() || pdf_boxes.is_empty() {
        return None;
    }

    let mut matched_indices: Vec<usize> = Vec::new();
    for (idx, run) in page_text.runs.iter().enumerate() {
        if pdf_boxes
            .iter()
            .any(|b| run.bbox.overlaps(*b, 2.0))
        {
            matched_indices.push(idx);
        }
    }

    if matched_indices.is_empty() {
        return None;
    }

    // If a single wide run is much wider than the highlight box, slice by word boundaries.
    if matched_indices.len() == 1 && pdf_boxes.len() == 1 {
        let run = &page_text.runs[matched_indices[0]];
        let hl = pdf_boxes[0];
        if run.bbox.width() > hl.width() * 1.4 && run.bbox.width() > 100.0 && run.text.len() > 20 {
            if let Some(sub) = slice_run_to_word_span(&run.text, run.bbox, hl) {
                let prefix = tail_chars(
                    &page_text.full_text[..run.page_offset_start],
                    DEFAULT_QUOTE_CONTEXT_CHARS,
                )
                .trim_start()
                .to_string();
                let suffix = head_chars(
                    &page_text.full_text[run.page_offset_end..],
                    DEFAULT_QUOTE_CONTEXT_CHARS,
                )
                .trim_end()
                .to_string();
                return Some(TextQuote {
                    exact: sub,
                    prefix,
                    suffix,
                });
            }
        }
    }

    let exact = matched_indices
        .iter()
        .map(|&idx| page_text.runs[idx].text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let exact_trimmed = exact.trim().to_string();
    if exact_trimmed.is_empty() {
        return None;
    }

    let first_start = page_text.runs[*matched_indices.first()?].page_offset_start;
    let last_end = page_text.runs[*matched_indices.last()?].page_offset_end;
    let prefix = tail_chars(
        &page_text.full_text[..first_start],
        DEFAULT_QUOTE_CONTEXT_CHARS,
    )
    .trim_start()
    .to_string();
    let suffix = head_chars(
        &page_text.full_text[last_end..],
        DEFAULT_QUOTE_CONTEXT_CHARS,
    )
    .trim_end()
    .to_string();

    Some(TextQuote {
        exact: exact_trimmed,
        prefix,
        suffix,
    })
}

fn slice_run_to_word_span(text: &str, run_bbox: PdfBox, hl_box: PdfBox) -> Option<String> {
    let run_w = run_bbox.width().max(1.0);
    let f0 = ((hl_box.llx - run_bbox.llx) / run_w).clamp(0.0, 1.0);
    let f1 = ((hl_box.urx - run_bbox.llx) / run_w).clamp(0.0, 1.0);
    if f1 <= f0 {
        return None;
    }

    let chars: Vec<(usize, char)> = text.char_indices().collect();
    if chars.is_empty() {
        return None;
    }

    let idx0 = ((f0 * chars.len() as f64).floor() as usize).min(chars.len() - 1);
    let idx1 = ((f1 * chars.len() as f64).ceil() as usize).clamp(idx0 + 1, chars.len());

    let mut byte_start = chars[idx0].0;
    while byte_start > 0 && !text[..byte_start].ends_with(char::is_whitespace) {
        let prev = text[..byte_start]
            .char_indices()
            .next_back()
            .map_or(0, |(i, _)| i);
        byte_start = prev;
    }

    let mut byte_end = if idx1 >= chars.len() {
        text.len()
    } else {
        chars[idx1].0
    };
    while byte_end < text.len() && !text[byte_end..].starts_with(char::is_whitespace) {
        let step = text[byte_end..].chars().next().map_or(1, char::len_utf8);
        byte_end += step;
    }

    let slice = text[byte_start..byte_end].trim();
    if slice.is_empty() {
        None
    } else {
        Some(slice.to_string())
    }
}

fn extract_nearby_text(page_text: &PageTextIndex, pdf_boxes: &[PdfBox]) -> Option<String> {
    if page_text.runs.is_empty() || pdf_boxes.is_empty() {
        return None;
    }

    let mut union = pdf_boxes[0];
    for b in &pdf_boxes[1..] {
        union.llx = union.llx.min(b.llx);
        union.lly = union.lly.min(b.lly);
        union.urx = union.urx.max(b.urx);
        union.ury = union.ury.max(b.ury);
    }

    let padded = union.expand(18.0, 14.0);
    let mut nearby_chunks: Vec<&str> = Vec::new();
    for run in &page_text.runs {
        if run.bbox.overlaps(padded, 0.0) {
            nearby_chunks.push(run.text.as_str());
        }
    }

    if nearby_chunks.is_empty() {
        return None;
    }

    let joined = nearby_chunks.join(" ");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(head_chars(trimmed, MAX_NEARBY_TEXT_CHARS).trim().to_string())
    }
}

/// Where `quote` appears on `page` of `pdf`: one rectangle per text line it covers. Line
/// positions and heights come from the page's text operators; widths are estimated from
/// character counts. Of several occurrences, the one whose context matches best is taken,
/// then the one nearest the normalized height `near_y`. `None` if the page lacks the quote.
pub fn locate_pdf_quote(
    pdf: &[u8],
    page: u32,
    quote: &TextQuote,
    near_y: f64,
) -> Option<PdfPageHighlight> {
    if pdf.len() as u64 > MAX_PDF_BYTES {
        return None;
    }
    catch_unwind(AssertUnwindSafe(|| locate_quote(pdf, page, quote, near_y))).ok()?
}

/// Calls `visit` with each page's number and text, in page order. A page's text is its text
/// runs in content-stream order, one per line, read within the same bounds as the annotation
/// scan; past them, pages have no text. Fails for PDFs over [`MAX_PDF_BYTES`], encrypted PDFs
/// and parser errors and panics.
pub fn visit_pdf_page_texts(pdf: &[u8], mut visit: impl FnMut(u32, &str)) -> Result<(), String> {
    if pdf.len() as u64 > MAX_PDF_BYTES {
        return Err(format!("PDF is larger than {MAX_PDF_BYTES} bytes"));
    }
    catch_unwind(AssertUnwindSafe(|| {
        let doc = load_pdf(pdf).map_err(|err| err.to_string())?;
        if doc.is_encrypted() {
            return Err("the PDF is encrypted".to_string());
        }
        let mut budget = MAX_PAGE_TEXT_DECOMPRESSED_BYTES;
        for (page, page_id) in doc.get_pages() {
            let runs = extract_raw_text_runs(&doc, page_id, &mut budget);
            let lines: Vec<&str> = runs.iter().map(|run| run.text.as_str()).collect();
            visit(page, &lines.join("\n"));
        }
        Ok(())
    }))
    .unwrap_or_else(|_| Err("the PDF parser panicked".to_string()))
}

fn locate_quote(pdf: &[u8], page: u32, quote: &TextQuote, near_y: f64) -> Option<PdfPageHighlight> {
    let doc = load_pdf(pdf).ok()?;
    if doc.is_encrypted() {
        return None;
    }
    let page_id = *doc.get_pages().get(&page)?;
    let page_dict = doc.get_dictionary(page_id).ok()?;
    let effective_box = resolve_effective_page_box(&doc, page_dict);
    let rotation_deg = resolve_page_rotation(&doc, page_dict);
    let mut budget = MAX_PAGE_TEXT_DECOMPRESSED_BYTES;
    let runs = build_page_text_index(&doc, page_id, &mut budget).runs;

    // Runs are joined by line breaks so hyphenated words rejoin as in the stored quote; each
    // char carries its index in `origin`, its (run, char-in-run) position.
    let mut origin: Vec<(usize, usize)> = Vec::new();
    let mut stream: Vec<(usize, char)> = Vec::new();
    for (r, run) in runs.iter().enumerate() {
        for (c, ch) in run.text.chars().enumerate() {
            stream.push((origin.len(), ch));
            origin.push((r, c));
        }
        stream.push((origin.len().saturating_sub(1), '\n'));
    }
    let (text, byte_map) = normalize_char_stream(&stream);
    let norm_quote = normalize_text(&quote.exact);
    if norm_quote.is_empty() {
        return None;
    }
    let norm_prefix = normalize_text(&quote.prefix);
    let norm_suffix = normalize_text(&quote.suffix);

    let mut best: Option<(f64, f64, Vec<NormRect>)> = None;
    for (start, _) in text.match_indices(&norm_quote) {
        let end = start + norm_quote.len();
        let (first_run, first_char) = origin[byte_map[start]];
        let (last_run, last_char) = origin[byte_map[end - 1]];
        let mut lines: Vec<PdfBox> = Vec::new();
        for (r, run) in runs.iter().enumerate().take(last_run + 1).skip(first_run) {
            let count = run.text.chars().count();
            let from = if r == first_run { first_char } else { 0 };
            let to = if r == last_run { last_char + 1 } else { count };
            let char_w = run.bbox.width() / count.max(1) as f64;
            let part = PdfBox {
                llx: run.bbox.llx + char_w * from as f64,
                urx: run.bbox.llx + char_w * to as f64,
                ..run.bbox
            };
            match lines.last_mut() {
                Some(line) if (line.center().1 - part.center().1).abs() <= 4.0 => {
                    line.llx = line.llx.min(part.llx);
                    line.urx = line.urx.max(part.urx);
                    line.lly = line.lly.min(part.lly);
                    line.ury = line.ury.max(part.ury);
                }
                _ => lines.push(part),
            }
        }
        let rects: Vec<NormRect> = lines
            .into_iter()
            .filter_map(|b| pdf_rect_to_norm_rect(b, effective_box, rotation_deg))
            .collect();
        let Some(first) = rects.first() else {
            continue;
        };
        let context = score_affix_context(&text, start, end, &norm_prefix, &norm_suffix);
        let distance = (first.y - near_y).abs();
        let better = best.as_ref().is_none_or(|(bc, bd, _)| {
            context > *bc + 1e-9 || ((context - *bc).abs() <= 1e-9 && distance < *bd)
        });
        if better {
            best = Some((context, distance, rects));
        }
    }

    best.map(|(_, _, rects)| PdfPageHighlight {
        page,
        viewport: viewport_for_page(effective_box, rotation_deg),
        rects,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(text: &str, x: f64, y: f64) -> PositionedTextRun {
        PositionedTextRun {
            text: text.to_string(),
            bbox: PdfBox { llx: x, lly: y - 5.0, urx: x + 10.0, ury: y + 5.0 },
            page_offset_start: 0,
            page_offset_end: 0,
        }
    }

    #[test]
    fn reading_order_groups_jittered_runs_into_lines_without_panicking() {
        // Heights 3pt apart chain into pairs that a "within 4pt" comparator cannot order.
        let mut runs: Vec<PositionedTextRun> = (0..300)
            .map(|i| run(&format!("{i}"), ((i * 37) % 300) as f64, 700.0 - 3.0 * (i % 50) as f64))
            .collect();
        runs.push(run("b", 50.0, 501.0));
        runs.push(run("a", 10.0, 499.0));
        sort_reading_order(&mut runs);
        let ys: Vec<f64> = runs.iter().map(|r| r.bbox.center().1).collect();
        assert!(ys.windows(2).all(|w| w[0] - w[1] > -4.0));
        let last: Vec<&str> = runs[runs.len() - 2..].iter().map(|r| r.text.as_str()).collect();
        assert_eq!(last, ["a", "b"]);
    }
}
