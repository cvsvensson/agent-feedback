use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::ValidationError;
use crate::primitives::{
    BlobRef, Geometry2D, LineSpan, NormRect, SafeRelativePath, Sha256Hex, ViewportInfo,
};

/// Artifact media classification used by viewers, resolvers, and anchor validation.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS,
)]
#[serde(rename_all = "snake_case")]
pub enum MediaType {
    Text,
    Markdown,
    Pdf,
    RasterImage,
    Svg,
    /// Jupyter notebook (`.ipynb`).
    Notebook,
}

impl MediaType {
    pub const fn is_spatial(self) -> bool {
        matches!(self, Self::Pdf | Self::RasterImage | Self::Svg)
    }

    pub const fn is_textual(self) -> bool {
        matches!(self, Self::Text | Self::Markdown | Self::Svg | Self::Notebook)
    }

    /// The media type a file extension (any case) names; `None` for other extensions, whose
    /// files are [`MediaType::Text`] if their content is text.
    pub fn from_extension(ext: &str) -> Option<Self> {
        match ext.to_ascii_lowercase().as_str() {
            "md" | "qmd" | "mdx" => Some(Self::Markdown),
            "ipynb" => Some(Self::Notebook),
            "pdf" => Some(Self::Pdf),
            "svg" => Some(Self::Svg),
            "png" | "jpg" | "jpeg" | "gif" | "webp" => Some(Self::RasterImage),
            _ => None,
        }
    }
}

/// Whether files with this extension (any case) are binary, so never shown as text.
pub fn is_binary_extension(ext: &str) -> bool {
    const BINARY_EXTENSIONS: &[&str] = &[
        "7z", "a", "avi", "bin", "bmp", "class", "dll", "dmg", "doc", "docx", "dylib", "eot",
        "exe", "flac", "gif", "gz", "ico", "iso", "jar", "jpeg", "jpg", "lib", "mov", "mp3", "mp4",
        "o", "obj", "ogg", "otf", "pdb", "pdf", "png", "ppt", "pptx", "pyc", "pyo", "rar", "so",
        "tar", "tiff", "ttf", "wasm", "wav", "webm", "webp", "woff", "woff2", "xls", "xlsx", "xz",
        "zip",
    ];
    BINARY_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str())
}

/// File change classification inside a Git diff entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum DiffChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
}

/// Comparison basis for a Git diff review target.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DiffBasis {
    WorkingTreeVsIndex,
    WorkingTreeVsHead {
        head_oid: String,
    },
    StagedVsHead {
        head_oid: String,
    },
    CommitRange {
        base_oid: String,
        head_oid: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        head_ref: Option<String>,
    },
}

impl DiffBasis {
    pub fn validate(&self) -> Result<(), ValidationError> {
        match self {
            Self::WorkingTreeVsIndex => Ok(()),
            Self::WorkingTreeVsHead { head_oid } | Self::StagedVsHead { head_oid } => {
                if head_oid.trim().is_empty() {
                    return Err(ValidationError::field(
                        "basis.head_oid",
                        "head_oid must not be empty",
                    ));
                }
                Ok(())
            }
            Self::CommitRange {
                base_oid, head_oid, ..
            } => {
                if base_oid.trim().is_empty() {
                    return Err(ValidationError::field(
                        "basis.base_oid",
                        "base_oid must not be empty",
                    ));
                }
                if head_oid.trim().is_empty() {
                    return Err(ValidationError::field(
                        "basis.head_oid",
                        "head_oid must not be empty",
                    ));
                }
                Ok(())
            }
        }
    }
}

/// Side of a Git diff addressed by a `DiffRange` or image-diff `SpatialRegion` selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum DiffSide {
    Old,
    New,
    Context,
    Hunk,
}

/// Semantic block category for rendered Markdown AST anchoring.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum MarkdownBlockKind {
    Paragraph,
    Heading,
    ListItem,
    CodeBlock,
    Blockquote,
    Table,
    MathBlock,
    ThematicBreak,
    Other,
}

/// Immutable text quote and surrounding context used for drift detection and re-anchoring.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct TextQuote {
    pub exact: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
}

/// Most rectangles in one [`PdfPageHighlight`].
pub const MAX_HIGHLIGHT_RECTS: usize = 256;

/// Most page segments in one `PdfText` selector.
pub const MAX_HIGHLIGHT_SEGMENTS: usize = 256;

/// Highlight rectangles on a single 1-based PDF page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct PdfPageHighlight {
    pub page: u32,
    pub viewport: ViewportInfo,
    pub rects: Vec<NormRect>,
}

impl PdfPageHighlight {
    pub fn validate(&self) -> Result<(), ValidationError> {
        if self.page == 0 {
            return Err(ValidationError::field(
                "segments.page",
                "PDF page numbers are 1-based and must be >= 1",
            ));
        }
        self.viewport.validate()?;
        if self.rects.is_empty() {
            return Err(ValidationError::field(
                "segments.rects",
                "PDF page highlight segment must contain at least one rectangle",
            ));
        }
        if self.rects.len() > MAX_HIGHLIGHT_RECTS {
            return Err(ValidationError::field(
                "segments.rects",
                format!("PDF page highlight segment has more than {MAX_HIGHLIGHT_RECTS} rectangles"),
            ));
        }
        for rect in &self.rects {
            rect.validate()?;
        }
        Ok(())
    }
}

/// Confidence tier of a source-tracing hint (`DESIGN.md §5`).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS,
)]
#[serde(rename_all = "snake_case")]
pub enum SourceConfidence {
    Deterministic,
    High,
    Heuristic,
}

/// Inverse-search link from a rendered artifact (PDF/Markdown) back to source file lines.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SourceHint {
    pub path: SafeRelativePath,
    pub lines: LineSpan,
    pub confidence: SourceConfidence,
    pub resolver: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl SourceHint {
    pub fn validate(&self) -> Result<(), ValidationError> {
        self.lines.validate()?;
        if self.resolver.trim().is_empty() {
            return Err(ValidationError::field(
                "source_hints.resolver",
                "resolver identifier must not be empty",
            ));
        }
        Ok(())
    }
}

/// What artifact is being reviewed (`DESIGN.md §3.3`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ArtifactTarget {
    /// Any file inside the workspace (code, text, Markdown, compiled PDF, image, SVG).
    WorkspaceFile {
        path: SafeRelativePath,
        media_type: MediaType,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<Sha256Hex>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        git_head_oid: Option<String>,
    },
    /// A file entry inside a local Git diff (working tree, staged, or commit range).
    GitDiffEntry {
        new_path: SafeRelativePath,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_path: Option<SafeRelativePath>,
        change_kind: DiffChangeKind,
        basis: DiffBasis,
        media_type: MediaType,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_blob_oid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_blob_oid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_sha256: Option<Sha256Hex>,
    },
}

impl ArtifactTarget {
    pub const fn media_type(&self) -> MediaType {
        match self {
            Self::WorkspaceFile { media_type, .. }
            | Self::GitDiffEntry { media_type, .. } => *media_type,
        }
    }

    pub const fn path(&self) -> &SafeRelativePath {
        match self {
            Self::WorkspaceFile { path, .. } => path,
            Self::GitDiffEntry { new_path, .. } => new_path,
        }
    }

    pub fn matches_path(&self, candidate: &str) -> bool {
        match self {
            Self::WorkspaceFile { path, .. } => path.as_str() == candidate,
            Self::GitDiffEntry {
                new_path, old_path, ..
            } => {
                new_path.as_str() == candidate
                    || old_path
                        .as_ref()
                        .is_some_and(|old| old.as_str() == candidate)
            }
        }
    }

    pub fn summary_label(&self) -> String {
        match self {
            Self::WorkspaceFile { path, .. } => path.as_str().to_owned(),
            Self::GitDiffEntry {
                new_path,
                old_path,
                change_kind,
                ..
            } => match old_path {
                Some(old) if old != new_path => format!("diff:{old}->{new_path}"),
                _ => format!("diff({change_kind:?}):{new_path}").to_lowercase(),
            },
        }
    }

    pub fn validate(&self) -> Result<(), ValidationError> {
        match self {
            Self::WorkspaceFile { git_head_oid, .. } => {
                if let Some(oid) = git_head_oid {
                    if oid.trim().is_empty() {
                        return Err(ValidationError::field(
                            "target.git_head_oid",
                            "git_head_oid must not be empty when present",
                        ));
                    }
                }
                Ok(())
            }
            Self::GitDiffEntry {
                basis,
                old_blob_oid,
                new_blob_oid,
                ..
            } => {
                basis.validate()?;
                if let Some(oid) = old_blob_oid {
                    if oid.trim().is_empty() {
                        return Err(ValidationError::field(
                            "target.old_blob_oid",
                            "old_blob_oid must not be empty when present",
                        ));
                    }
                }
                if let Some(oid) = new_blob_oid {
                    if oid.trim().is_empty() {
                        return Err(ValidationError::field(
                            "target.new_blob_oid",
                            "new_blob_oid must not be empty when present",
                        ));
                    }
                }
                Ok(())
            }
        }
    }
}

/// Discriminant tag for filtering feedback threads by selector kind (`DESIGN.md §7.1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum SelectorKind {
    WholeArtifact,
    TextRange,
    DiffRange,
    MarkdownBlock,
    PdfText,
    SpatialRegion,
    NotebookCell,
}

/// Where inside an artifact a feedback thread is anchored (`DESIGN.md §3.3`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AnchorSelector {
    /// Whole-file or whole-diff-entry comment.
    WholeArtifact,

    /// Source code, plain text, or raw Markdown line/column span.
    TextRange {
        lines: LineSpan,
        quote: TextQuote,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        heading_or_symbol_path: Vec<String>,
    },

    /// Local Git diff line(s), side-by-side span, or unified hunk range.
    DiffRange {
        side: DiffSide,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_lines: Option<LineSpan>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_lines: Option<LineSpan>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hunk_header: Option<String>,
        quote: TextQuote,
    },

    /// Rendered Markdown block/selection synced with raw `.md` lines via AST `data-source-line`.
    MarkdownBlock {
        heading_path: Vec<String>,
        block_kind: MarkdownBlockKind,
        block_ordinal: u32,
        quote: TextQuote,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_lines: Option<LineSpan>,
    },

    /// Single-page or multi-page selectable PDF text highlight.
    PdfText {
        segments: Vec<PdfPageHighlight>,
        quote: TextQuote,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        outline_path: Vec<String>,
    },

    /// Unified 2D pin or bounding box across PDF pages, raster images, SVGs, and image diffs.
    SpatialRegion {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        page: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff_side: Option<DiffSide>,
        geometry: Geometry2D,
        viewport: ViewportInfo,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        snapshot: Option<BlobRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_snapshot: Option<BlobRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        nearby_text: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        outline_path: Vec<String>,
    },

    /// Lines of one Jupyter notebook cell's source. `lines` count from the cell's first line;
    /// `cell_index` is 0-based and `cell_id` is the nbformat cell id, when the notebook has one.
    NotebookCell {
        cell_index: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cell_id: Option<String>,
        lines: LineSpan,
        quote: TextQuote,
    },
}

impl AnchorSelector {
    pub const fn kind(&self) -> SelectorKind {
        match self {
            Self::WholeArtifact => SelectorKind::WholeArtifact,
            Self::TextRange { .. } => SelectorKind::TextRange,
            Self::DiffRange { .. } => SelectorKind::DiffRange,
            Self::MarkdownBlock { .. } => SelectorKind::MarkdownBlock,
            Self::PdfText { .. } => SelectorKind::PdfText,
            Self::SpatialRegion { .. } => SelectorKind::SpatialRegion,
            Self::NotebookCell { .. } => SelectorKind::NotebookCell,
        }
    }

    pub const fn quote(&self) -> Option<&TextQuote> {
        match self {
            Self::TextRange { quote, .. }
            | Self::DiffRange { quote, .. }
            | Self::MarkdownBlock { quote, .. }
            | Self::PdfText { quote, .. }
            | Self::NotebookCell { quote, .. } => Some(quote),
            Self::WholeArtifact | Self::SpatialRegion { .. } => None,
        }
    }

    /// The anchored lines of the artifact file for a text selector (the new side of a diff, if
    /// any). `None` for a notebook cell, whose lines count from the cell's start.
    pub fn lines(&self) -> Option<LineSpan> {
        match self {
            Self::TextRange { lines, .. } => Some(*lines),
            Self::DiffRange {
                old_lines,
                new_lines,
                ..
            } => new_lines.or(*old_lines),
            Self::MarkdownBlock { source_lines, .. } => *source_lines,
            Self::WholeArtifact
            | Self::PdfText { .. }
            | Self::SpatialRegion { .. }
            | Self::NotebookCell { .. } => None,
        }
    }

    pub const fn snapshot(&self) -> Option<&BlobRef> {
        match self {
            Self::SpatialRegion { snapshot, .. } => snapshot.as_ref(),
            _ => None,
        }
    }

    pub const fn context_snapshot(&self) -> Option<&BlobRef> {
        match self {
            Self::SpatialRegion {
                context_snapshot, ..
            } => context_snapshot.as_ref(),
            _ => None,
        }
    }
}

/// Factored immutable artifact anchor stored with its thread.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ArtifactAnchor {
    pub target: ArtifactTarget,
    pub selector: AnchorSelector,
}

impl ArtifactAnchor {
    /// Enforces all structural and cross-field target/selector invariants (`DESIGN.md §3.3`).
    pub fn validate(&self) -> Result<(), ValidationError> {
        self.target.validate()?;
        let media_type = self.target.media_type();

        match &self.selector {
            AnchorSelector::WholeArtifact => Ok(()),

            AnchorSelector::TextRange { lines, .. } => {
                if matches!(self.target, ArtifactTarget::GitDiffEntry { .. }) {
                    return Err(ValidationError::field(
                        "selector",
                        "TextRange selector cannot target GitDiffEntry; use DiffRange",
                    ));
                }
                if !media_type.is_textual() {
                    return Err(ValidationError::field(
                        "selector",
                        format!(
                            "TextRange selector requires textual media_type (text, markdown, svg), got {media_type:?}"
                        ),
                    ));
                }
                lines.validate()
            }

            AnchorSelector::DiffRange {
                side,
                old_lines,
                new_lines,
                hunk_header,
                ..
            } => {
                let ArtifactTarget::GitDiffEntry { change_kind, .. } = &self.target else {
                    return Err(ValidationError::field(
                        "selector",
                        "DiffRange selector requires a GitDiffEntry target",
                    ));
                };

                if let Some(span) = old_lines {
                    span.validate()?;
                }
                if let Some(span) = new_lines {
                    span.validate()?;
                }

                match side {
                    DiffSide::Old => {
                        if *change_kind == DiffChangeKind::Added {
                            return Err(ValidationError::field(
                                "selector.side",
                                "DiffSide::Old is invalid for an added file",
                            ));
                        }
                        if old_lines.is_none() || new_lines.is_some() {
                            return Err(ValidationError::field(
                                "selector",
                                "DiffSide::Old requires old_lines=Some and new_lines=None",
                            ));
                        }
                    }
                    DiffSide::New => {
                        if *change_kind == DiffChangeKind::Deleted {
                            return Err(ValidationError::field(
                                "selector.side",
                                "DiffSide::New is invalid for a deleted file",
                            ));
                        }
                        if new_lines.is_none() || old_lines.is_some() {
                            return Err(ValidationError::field(
                                "selector",
                                "DiffSide::New requires new_lines=Some and old_lines=None",
                            ));
                        }
                    }
                    DiffSide::Context => {
                        if old_lines.is_none() || new_lines.is_none() {
                            return Err(ValidationError::field(
                                "selector",
                                "DiffSide::Context requires both old_lines and new_lines",
                            ));
                        }
                    }
                    DiffSide::Hunk => {
                        let has_header =
                            hunk_header.as_deref().is_some_and(|h| !h.trim().is_empty());
                        if old_lines.is_none() && new_lines.is_none() && !has_header {
                            return Err(ValidationError::field(
                                "selector",
                                "DiffSide::Hunk requires old_lines, new_lines, or non-empty hunk_header",
                            ));
                        }
                    }
                }
                Ok(())
            }

            AnchorSelector::MarkdownBlock { source_lines, .. } => {
                if matches!(self.target, ArtifactTarget::GitDiffEntry { .. }) {
                    return Err(ValidationError::field(
                        "selector",
                        "MarkdownBlock selector cannot target GitDiffEntry",
                    ));
                }
                if media_type != MediaType::Markdown {
                    return Err(ValidationError::field(
                        "selector",
                        format!(
                            "MarkdownBlock selector requires MediaType::Markdown, got {media_type:?}"
                        ),
                    ));
                }
                if let Some(lines) = source_lines {
                    lines.validate()?;
                }
                Ok(())
            }

            AnchorSelector::PdfText {
                segments, quote, ..
            } => {
                if media_type != MediaType::Pdf {
                    return Err(ValidationError::field(
                        "selector",
                        format!("PdfText selector requires MediaType::Pdf, got {media_type:?}"),
                    ));
                }
                if segments.is_empty() {
                    return Err(ValidationError::field(
                        "selector.segments",
                        "PdfText selector must contain at least one page highlight segment",
                    ));
                }
                if segments.len() > MAX_HIGHLIGHT_SEGMENTS {
                    return Err(ValidationError::field(
                        "selector.segments",
                        format!("PdfText selector has more than {MAX_HIGHLIGHT_SEGMENTS} segments"),
                    ));
                }
                if quote.exact.is_empty() {
                    return Err(ValidationError::field(
                        "selector.quote.exact",
                        "PdfText selector requires non-empty quote.exact",
                    ));
                }
                for seg in segments {
                    seg.validate()?;
                }
                Ok(())
            }

            AnchorSelector::SpatialRegion {
                page,
                diff_side,
                geometry,
                viewport,
                snapshot,
                context_snapshot,
                ..
            } => {
                if !media_type.is_spatial() {
                    return Err(ValidationError::field(
                        "selector",
                        format!(
                            "SpatialRegion selector requires spatial media_type (pdf, raster_image, svg), got {media_type:?}"
                        ),
                    ));
                }
                if media_type == MediaType::Pdf {
                    match page {
                        Some(p) if *p >= 1 => {}
                        _ => {
                            return Err(ValidationError::field(
                                "selector.page",
                                "SpatialRegion on MediaType::Pdf requires 1-based page >= 1",
                            ));
                        }
                    }
                } else if page.is_some() {
                    return Err(ValidationError::field(
                        "selector.page",
                        format!(
                            "SpatialRegion.page must be None for non-PDF media_type {media_type:?}"
                        ),
                    ));
                }

                match (&self.target, diff_side) {
                    (ArtifactTarget::GitDiffEntry { .. }, Some(side)) => {
                        if !matches!(side, DiffSide::Old | DiffSide::New) {
                            return Err(ValidationError::field(
                                "selector.diff_side",
                                "SpatialRegion diff_side must be `old` or `new`",
                            ));
                        }
                    }
                    (ArtifactTarget::GitDiffEntry { .. }, None) => {}
                    (_, Some(_)) => {
                        return Err(ValidationError::field(
                            "selector.diff_side",
                            "SpatialRegion.diff_side is only valid for GitDiffEntry targets",
                        ));
                    }
                    (_, None) => {}
                }

                geometry.validate()?;
                viewport.validate()?;
                if let Some(blob) = snapshot {
                    blob.validate()?;
                }
                if let Some(blob) = context_snapshot {
                    blob.validate()?;
                }
                Ok(())
            }

            AnchorSelector::NotebookCell { cell_id, lines, .. } => {
                if media_type != MediaType::Notebook
                    || matches!(self.target, ArtifactTarget::GitDiffEntry { .. })
                {
                    return Err(ValidationError::field(
                        "selector",
                        "NotebookCell selector requires a WorkspaceFile with MediaType::Notebook",
                    ));
                }
                if cell_id.as_deref().is_some_and(|id| id.trim().is_empty()) {
                    return Err(ValidationError::field(
                        "selector.cell_id",
                        "cell_id must not be empty when present",
                    ));
                }
                lines.validate()
            }
        }
    }
}
