//! Deterministic and heuristic source-tracing resolvers
//! (MarkdownDom, SyncTeX, Typst, Markdown/Quarto, Heuristic).

pub mod coords;
pub mod error;
pub mod heuristic;
pub mod markdown_resolver;
pub mod pdf_annots;
pub mod pipeline;
pub mod synctex;
pub mod typst_resolver;
pub mod util;

pub use coords::{
    bp_to_sp, sample_points_for_geometry, sp_to_bp, unrotate_norm_point, unrotate_norm_rect,
    unrotated_page_size_bp, PdfPointBp, PdfRectBp, TEX_SP_PER_BP,
};
pub use error::ResolverError;
pub use heuristic::HeuristicTextResolver;
pub use markdown_resolver::{
    parse_markdown_blocks, strip_yaml_frontmatter, MarkdownDomResolver, MarkdownQuartoResolver,
    ParsedMarkdownBlock,
};
pub use pdf_annots::{
    extract_pdf_annotations, extract_pdf_annotations_from_bytes, locate_pdf_quote,
    visit_pdf_page_texts, ExtractedPdfAnnotation,
    PdfAnnotationSubtype, MAX_ANNOTATIONS_PER_PDF, MAX_PDF_BYTES,
};
pub use pipeline::{ResolverPipeline, SourceResolver};
pub use synctex::{SyncTeXResolver, SyncTexIndex, SyncTexNode, SyncTexNodeKind};
pub use typst_resolver::{ParsedTypstFile, TypstResolver};

pub const CRATE_NAME: &str = "feedback-resolvers";
