#![forbid(unsafe_code)]
//! Canonical domain types, validation, coordinate helpers, and the 2-state
//! (`open` | `resolved`) feedback lifecycle (`DESIGN.md §3`).
//!
//! Layer 0 invariant: **zero** filesystem, network, or process I/O.

pub mod anchor;
pub mod error;
pub mod item;
pub mod primitives;
pub mod protocol;
pub mod provenance;
pub mod state_machine;

pub use anchor::{
    is_binary_extension, AnchorSelector, ArtifactAnchor, ArtifactTarget, DiffBasis, DiffChangeKind,
    DiffSide, MarkdownBlockKind, MediaType, PdfPageHighlight, SelectorKind, SourceConfidence,
    SourceHint, TextQuote, MAX_HIGHLIGHT_RECTS, MAX_HIGHLIGHT_SEGMENTS,
};
pub use error::{DomainError, ValidationError};
pub use item::{
    AuthorKind, CommentMessage, FeedbackItem, FeedbackStatus, TextBaseline,
    CURRENT_SCHEMA_VERSION,
};
pub use primitives::{
    extract_text_quote, line_byte_ranges, normalize_uuid_prefix, resolve_short_id, utf16_col_to_utf8_byte,
    utf8_byte_to_utf16_col, BlobRef, Geometry2D, LineSpan, MessageId, NormRect, SafeRelativePath,
    Sha256Hex, ThreadId, ViewportInfo, DEFAULT_QUOTE_CONTEXT_CHARS,
    IGNORED_WORKSPACE_DIRS, MIN_SHORT_ID_PREFIX_LEN,
};
pub use protocol::{
    blob_path, AnchorDriftStatus, AnchorResolution, ArtifactContent, BlobUploadResponse,
    CreateFeedbackRequest, DeleteFeedbackRequest, FeedbackDetail,
    FeedbackSummary, GitDiffFileSummary, HostEvent, IncomingDecisionRequest, ListFeedbackQuery,
    ListFeedbackResponse, ProtocolWireSchema, ReopenFeedbackRequest, ReplyFeedbackRequest,
    ResolveFeedbackRequest, ShowChangeResponse, StatusCounts, StoreAction, ThreadRef,
    WorkspaceFileEntry,
    PROTOCOL_VERSION, SUMMARY_QUOTE_MAX_CHARS,
};
pub use provenance::ThreadOrigin;
