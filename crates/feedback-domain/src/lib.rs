//! Canonical domain types, validation, coordinate helpers, and the 4-state
//! two-step verification state machine for AgentFeedback (`DESIGN.md §3`).
//!
//! Layer 0 invariant: **zero** filesystem, network, or process I/O.

pub mod anchor;
pub mod error;
pub mod item;
pub mod primitives;
pub mod protocol;
pub mod state_machine;

pub use anchor::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, DiffBasis, DiffChangeKind, DiffSide,
    MarkdownBlockKind, MediaType, PdfPageHighlight, SelectorKind, SourceConfidence, SourceHint,
    TextQuote,
};
pub use error::{DomainError, ValidationError};
pub use item::{
    AddressedInfo, Author, FeedbackItem, FeedbackStatus, HumanRole, MessageKind,
    ResolutionDisposition, ResolvedInfo, Severity, ThreadMessage, CURRENT_SCHEMA_VERSION,
};
pub use primitives::{
    extract_text_quote, normalize_uuid_prefix, resolve_short_id, utf16_col_to_utf8_byte,
    utf8_byte_to_utf16_col, BlobRef, Geometry2D, LineSpan, MessageId, NormRect, SafeRelativePath,
    Sha256Hex, ShortUuid, ThreadId, ViewportInfo, DEFAULT_QUOTE_CONTEXT_CHARS,
    MIN_SHORT_ID_PREFIX_LEN,
};
pub use protocol::{
    AddressFeedbackRequest, AnchorDriftStatus, AnchorResolution, ArtifactContent,
    BlobUploadResponse, BulkResolveRequest, BulkResolveResponse, CreateFeedbackRequest,
    DeleteFeedbackRequest, DiffHunk, DiffLine, DiffLineKind, FeedbackDetail, FeedbackPatchBundle,
    FeedbackSummary, GitDiffFileSummary, HostEvent, ImportReport, ImportWarning, ListFeedbackQuery,
    ListFeedbackResponse, ProtocolWireSchema, ReopenFeedbackRequest, ReplyFeedbackRequest,
    ResolveFeedbackRequest, StatusCounts, ThreadPatch, WorkspaceFileEntry, SUMMARY_QUOTE_MAX_CHARS,
};
pub use state_machine::{CreateFeedbackInput, FeedbackCommand, StateMachineConfig};
