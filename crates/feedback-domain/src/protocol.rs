use std::path::Path;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::anchor::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, DiffBasis, DiffChangeKind, MediaType,
    SelectorKind, SourceConfidence, SourceHint,
};
use crate::item::{AuthorKind, FeedbackItem, FeedbackStatus};
use crate::primitives::{BlobRef, LineSpan, SafeRelativePath, Sha256Hex, ThreadId};
use crate::provenance::ThreadOrigin;

/// Maximum number of characters included in `FeedbackSummary::quote_excerpt`.
pub const SUMMARY_QUOTE_MAX_CHARS: usize = 200;

/// Ephemeral drift status computed during live re-anchoring (`DESIGN.md §4.2`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AnchorDriftStatus {
    Exact,
    Shifted,
    ModifiedInPlace,
    Ambiguous,
    Detached,
    CommittedInHead { head_oid: String },
    Reverted,
}

/// Ephemeral live re-anchoring result paired with persisted threads on read (`DESIGN.md §4.2`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AnchorResolution {
    pub status: AnchorDriftStatus,
    pub confidence: SourceConfidence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_selector: Option<AnchorSelector>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl AnchorResolution {
    pub fn exact(selector: AnchorSelector) -> Self {
        Self {
            status: AnchorDriftStatus::Exact,
            confidence: SourceConfidence::Deterministic,
            resolved_selector: Some(selector),
            note: None,
        }
    }
}

/// Aggregated feedback status counts across threads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct StatusCounts {
    pub open: u32,
    pub resolved: u32,
    /// Resolved threads awaiting user review (included in `resolved`).
    #[serde(default)]
    pub awaiting_review: u32,
    /// Incoming threads; not included in any other count.
    #[serde(default)]
    #[ts(as = "Option<u32>", optional)]
    pub incoming: u32,
    pub total: u32,
}

impl StatusCounts {
    pub fn increment(&mut self, item: &FeedbackItem) {
        match item.status {
            FeedbackStatus::Open => self.open += 1,
            FeedbackStatus::Resolved => self.resolved += 1,
        }
        if item.awaiting_review {
            self.awaiting_review += 1;
        }
        self.total += 1;
    }
}

/// Compact projection returned by `list_feedback` (no base64 blobs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct FeedbackSummary {
    pub id: ThreadId,
    pub short_id: String,
    pub etag: Sha256Hex,
    pub status: FeedbackStatus,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub awaiting_review: bool,
    pub selector_kind: SelectorKind,
    pub target_summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<SafeRelativePath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub best_source_hint: Option<SourceHint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote_excerpt: Option<String>,
    pub has_snapshot: bool,
    /// Absolute path of the snapshot crop PNG.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_path: Option<String>,
    pub first_comment: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_comment: Option<String>,
    pub comment_count: u32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drift_status: Option<AnchorDriftStatus>,
    #[ts(as = "Option<ThreadOrigin>", optional)]
    pub origin: ThreadOrigin,
    /// Imported and not yet kept by the user; hidden from agents.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub incoming: bool,
}

/// Absolute path of a blob stored in `blobs_dir`.
pub fn blob_path(blobs_dir: &Path, blob: &BlobRef) -> String {
    blobs_dir
        .join(format!("{}.png", blob.sha256))
        .to_string_lossy()
        .into_owned()
}

impl FeedbackSummary {
    pub fn from_item(
        item: &FeedbackItem,
        etag: Sha256Hex,
        resolution: Option<&AnchorResolution>,
        blobs_dir: &Path,
    ) -> Self {
        let best_source_hint = item
            .source_hints
            .iter()
            .min_by_key(|hint| hint.confidence)
            .cloned();

        let quote_excerpt = item
            .anchor
            .selector
            .quote()
            .map(|q| truncate_chars(&q.exact, SUMMARY_QUOTE_MAX_CHARS))
            .filter(|q| !q.is_empty());

        let snapshot_blob = item.anchor.selector.snapshot();
        let has_snapshot = snapshot_blob.is_some();
        let snapshot_path = snapshot_blob.map(|blob| blob_path(blobs_dir, blob));

        let first_comment = item
            .comments
            .first()
            .map(|c| c.body.clone())
            .unwrap_or_default();
        let last_comment = if item.comments.len() > 1 {
            item.comments.last().map(|c| c.body.clone())
        } else {
            None
        };

        Self {
            id: item.id,
            short_id: item.id.short_id(),
            etag,
            status: item.status,
            awaiting_review: item.awaiting_review,
            selector_kind: item.anchor.selector.kind(),
            target_summary: item.anchor.target.summary_label(),
            target_path: item.anchor.target.path().cloned(),
            best_source_hint,
            quote_excerpt,
            has_snapshot,
            snapshot_path,
            first_comment,
            last_comment,
            comment_count: u32::try_from(item.comments.len()).unwrap_or(u32::MAX),
            created_at: item.created_at,
            updated_at: item.updated_at,
            drift_status: resolution.map(|r| r.status.clone()),
            origin: item.origin.clone(),
            incoming: item.incoming,
        }
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let char_count = text.chars().count();
    if char_count <= max_chars {
        return text.to_owned();
    }
    if max_chars <= 3 {
        return text.chars().take(max_chars).collect();
    }
    let mut out: String = text.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

/// Filter & pagination parameters for `list_feedback`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ListFeedbackQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Vec<FeedbackStatus>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<SelectorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
    /// Also list Incoming threads (flagged `incoming`); ignored for agents.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_incoming: bool,
}

/// Response returned by `list_feedback`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ListFeedbackResponse {
    pub counts: StatusCounts,
    pub items: Vec<FeedbackSummary>,
    pub total_matched: u32,
}

/// Full thread detail paired with optimistic concurrency `etag` and live `AnchorResolution`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct FeedbackDetail {
    pub item: FeedbackItem,
    pub etag: Sha256Hex,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<AnchorResolution>,
    /// Absolute path of the snapshot crop PNG.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_path: Option<String>,
    /// Absolute path of the context crop PNG.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_snapshot_path: Option<String>,
}

/// Workspace file entry returned to single-file viewer / editor integrations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct WorkspaceFileEntry {
    pub path: SafeRelativePath,
    pub media_type: MediaType,
    #[ts(type = "number")]
    pub size_bytes: u64,
    pub open_count: u32,
    pub resolved_count: u32,
    pub total_count: u32,
}

/// Line classification inside a parsed unified diff hunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Added,
    Deleted,
    NoNewline,
}

/// Single line inside a `DiffHunk`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_line: Option<u32>,
    pub content: String,
}

/// Parsed unified diff hunk shared by `feedback-git` and `DiffViewer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub lines: Vec<DiffLine>,
}

/// Changed file entry returned when listing local Git diffs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct GitDiffFileSummary {
    pub new_path: SafeRelativePath,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<SafeRelativePath>,
    pub change_kind: DiffChangeKind,
    pub media_type: MediaType,
    pub basis: DiffBasis,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    pub open_count: u32,
    pub resolved_count: u32,
    pub total_count: u32,
}

/// Canonical artifact payload shared across HTTP, stdio-RPC, and viewers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ArtifactContent {
    Text {
        path: SafeRelativePath,
        media_type: MediaType,
        sha256: Sha256Hex,
        #[ts(type = "number")]
        size_bytes: u64,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        git_head_oid: Option<String>,
    },
    Binary {
        target: ArtifactTarget,
        media_type: MediaType,
        sha256: Sha256Hex,
        #[ts(type = "number")]
        size_bytes: u64,
        mime_type: String,
        raw_url: String,
    },
    Diff {
        new_path: SafeRelativePath,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_path: Option<SafeRelativePath>,
        change_kind: DiffChangeKind,
        basis: DiffBasis,
        media_type: MediaType,
        is_binary: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_blob_oid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_blob_oid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_sha256: Option<Sha256Hex>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        hunks: Vec<DiffHunk>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        raw_patch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_raw_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_raw_url: Option<String>,
    },
}

/// Real-time host push notification broadcast over `/api/events` WebSocket and `--stdio-rpc`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "event")]
pub enum HostEvent {
    #[serde(rename = "store.updated")]
    StoreUpdated {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<ThreadId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        etag: Option<Sha256Hex>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        action: Option<String>,
    },
    #[serde(rename = "artifact.changed")]
    ArtifactChanged { paths: Vec<SafeRelativePath> },
    #[serde(rename = "git.changed")]
    GitChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        head_oid: Option<String>,
    },
}

/// Canonical transport request payload for creating a new feedback thread.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CreateFeedbackRequest {
    pub anchor: ArtifactAnchor,
    pub body: String,
    #[serde(default)]
    pub author: AuthorKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_hints: Vec<SourceHint>,
}

/// Canonical transport request payload for appending a reply comment to a thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ReplyFeedbackRequest {
    pub body: String,
    #[serde(default)]
    pub author: AuthorKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Canonical transport request payload for resolving a feedback thread.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ResolveFeedbackRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<String>,
    #[serde(default)]
    pub author: AuthorKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Canonical transport request payload for reopening a feedback thread.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ReopenFeedbackRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<String>,
    #[serde(default)]
    pub author: AuthorKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Canonical transport request payload for deleting a thread.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct DeleteFeedbackRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// A thread chosen by the user, pinned to the content they saw when `expected_etag` is given.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ThreadRef {
    /// Full UUID or unambiguous >= 6-character prefix.
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Request to keep (adopt) or delete (dismiss) Incoming threads in one call.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct IncomingDecisionRequest {
    pub threads: Vec<ThreadRef>,
}

/// Metadata returned after storing a content-addressed PNG blob.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct BlobUploadResponse {
    pub blob: BlobRef,
}

/// What Show Change compares: the commented text file when the comment was written, and the
/// commented lines in the file now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ShowChangeResponse {
    pub path: SafeRelativePath,
    pub baseline_text: String,
    pub lines: LineSpan,
    /// The file now differs from `baseline_text`.
    pub changed: bool,
}

/// Aggregate root used purely for exporting `schemas/protocol-wire.schema.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProtocolWireSchema {
    pub feedback_detail: FeedbackDetail,
    pub list_feedback_query: ListFeedbackQuery,
    pub list_feedback_response: ListFeedbackResponse,
    pub workspace_file_entry: WorkspaceFileEntry,
    pub git_diff_file_summary: GitDiffFileSummary,
    pub artifact_content: ArtifactContent,
    pub host_event: HostEvent,
    pub create_feedback_request: CreateFeedbackRequest,
    pub reply_feedback_request: ReplyFeedbackRequest,
    pub resolve_feedback_request: ResolveFeedbackRequest,
    pub reopen_feedback_request: ReopenFeedbackRequest,
    pub delete_feedback_request: DeleteFeedbackRequest,
    pub incoming_decision_request: IncomingDecisionRequest,
    pub blob_upload_response: BlobUploadResponse,
    pub show_change_response: ShowChangeResponse,
}
