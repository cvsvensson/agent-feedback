use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::anchor::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, DiffBasis, DiffChangeKind, MediaType,
    SelectorKind, SourceConfidence, SourceHint,
};
use crate::item::{
    Author, FeedbackItem, FeedbackStatus, ResolutionDisposition, Severity, ThreadMessage,
};
use crate::primitives::{BlobRef, SafeRelativePath, Sha256Hex, ThreadId};

/// Maximum number of characters included in `FeedbackSummary::quote_excerpt`.
pub const SUMMARY_QUOTE_MAX_CHARS: usize = 200;

/// Ephemeral drift status computed during live re-anchoring (`DESIGN.md §4.4`).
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

/// Ephemeral live re-anchoring result paired with persisted threads on read (`DESIGN.md §4.4`).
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

/// Aggregated feedback status counts across non-deleted threads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct StatusCounts {
    pub open: u32,
    pub needs_clarification: u32,
    pub addressed: u32,
    pub resolved: u32,
    pub total: u32,
}

impl StatusCounts {
    pub fn increment(&mut self, status: FeedbackStatus) {
        match status {
            FeedbackStatus::Open => self.open += 1,
            FeedbackStatus::NeedsClarification => self.needs_clarification += 1,
            FeedbackStatus::Addressed => self.addressed += 1,
            FeedbackStatus::Resolved => self.resolved += 1,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<Severity>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub tags: BTreeSet<String>,
    pub selector_kind: SelectorKind,
    pub target_summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<SafeRelativePath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub best_source_hint: Option<SourceHint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote_excerpt: Option<String>,
    pub has_snapshot: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_rel_path: Option<SafeRelativePath>,
    pub message_count: u32,
    pub created_by: Author,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drift_status: Option<AnchorDriftStatus>,
}

impl FeedbackSummary {
    pub fn from_item(
        item: &FeedbackItem,
        etag: Sha256Hex,
        resolution: Option<&AnchorResolution>,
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
        let snapshot_rel_path = snapshot_blob.and_then(|blob| {
            SafeRelativePath::new(format!(".agent-feedback/blobs/{}.png", blob.sha256)).ok()
        });

        Self {
            id: item.id,
            short_id: item.id.short_id(),
            etag,
            status: item.status,
            severity: item.severity,
            tags: item.tags.clone(),
            selector_kind: item.anchor.selector.kind(),
            target_summary: item.anchor.target.summary_label(),
            target_path: item.anchor.target.path().cloned(),
            best_source_hint,
            quote_excerpt,
            has_snapshot,
            snapshot_rel_path,
            message_count: u32::try_from(item.messages.len()).unwrap_or(u32::MAX),
            created_by: item.created_by.clone(),
            created_at: item.created_at,
            updated_at: item.updated_at,
            drift_status: resolution.map(|r| r.status.clone()),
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
    pub severity: Option<Severity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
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
}

/// Offline collaborator delta patch exported from standalone `.html` review bundles (`DESIGN.md §4.3`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct FeedbackPatchBundle {
    pub schema_version: u32,
    pub bundle_id: Uuid,
    pub exported_at: DateTime<Utc>,
    #[serde(default)]
    pub base_thread_tips: BTreeMap<ThreadId, crate::primitives::MessageId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub new_threads: Vec<FeedbackItem>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thread_patches: Vec<ThreadPatch>,
    /// Base64-encoded PNG payloads keyed by expected SHA-256 hex digest.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub blobs: BTreeMap<Sha256Hex, String>,
}

/// Per-thread delta inside a `FeedbackPatchBundle`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ThreadPatch {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub appended_messages: Vec<ThreadMessage>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub added_tags: BTreeSet<String>,
}

/// Idempotent merge summary returned by `agent-feedback import`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ImportReport {
    pub bundle_id: Uuid,
    pub created_threads: u32,
    pub updated_threads: u32,
    pub skipped_tombstones: u32,
    pub noop_threads: u32,
    pub imported_messages: u32,
    pub written_blobs: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<ImportWarning>,
}

/// Non-fatal conflict or advisory warning emitted during `agent-feedback import`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ImportWarning {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub code: String,
    pub message: String,
}

/// Workspace file tree entry returned to Browser Studio and VS Code sidebar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct WorkspaceFileEntry {
    pub path: SafeRelativePath,
    pub media_type: MediaType,
    #[ts(type = "number")]
    pub size_bytes: u64,
    pub open_count: u32,
    pub addressed_count: u32,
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
    pub addressed_count: u32,
    pub total_count: u32,
}

/// Canonical artifact payload shared across HTTP, stdio-RPC, and offline `.html` bundles.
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
    pub author: Author,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<Severity>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub tags: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_status: Option<FeedbackStatus>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_hints: Vec<SourceHint>,
}

/// Canonical transport request payload for replying (or requesting clarification) on a thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ReplyFeedbackRequest {
    pub body: String,
    pub author: Author,
    #[serde(default)]
    pub needs_clarification: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Canonical transport request payload for marking a thread as `Addressed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AddressFeedbackRequest {
    pub summary: String,
    pub author: Author,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_sha256: Option<Sha256Hex>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_touched: Vec<SafeRelativePath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Canonical transport request payload for resolving a feedback thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ResolveFeedbackRequest {
    pub disposition: ResolutionDisposition,
    pub author: Author,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Canonical transport request payload for bulk-resolving threads (e.g. all `addressed`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct BulkResolveRequest {
    pub author: Author,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<FeedbackStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disposition: Option<ResolutionDisposition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_ids: Option<Vec<ThreadId>>,
}

/// Response returned after a bulk-resolve operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct BulkResolveResponse {
    pub resolved_ids: Vec<ThreadId>,
    pub resolved_count: u32,
}

/// Canonical transport request payload for reopening a thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ReopenFeedbackRequest {
    pub author: Author,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Canonical transport request payload for soft-deleting a thread.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct DeleteFeedbackRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_etag: Option<Sha256Hex>,
}

/// Metadata returned after storing a content-addressed PNG blob.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct BlobUploadResponse {
    pub blob: BlobRef,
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
    pub import_report: ImportReport,
    pub create_feedback_request: CreateFeedbackRequest,
    pub reply_feedback_request: ReplyFeedbackRequest,
    pub address_feedback_request: AddressFeedbackRequest,
    pub resolve_feedback_request: ResolveFeedbackRequest,
    pub bulk_resolve_request: BulkResolveRequest,
    pub bulk_resolve_response: BulkResolveResponse,
    pub reopen_feedback_request: ReopenFeedbackRequest,
    pub delete_feedback_request: DeleteFeedbackRequest,
    pub blob_upload_response: BlobUploadResponse,
}
