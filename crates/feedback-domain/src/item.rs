use std::collections::HashSet;
use std::fmt;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::anchor::{ArtifactAnchor, SourceHint};
use crate::error::{DomainError, ValidationError};
use crate::primitives::{LineSpan, MessageId, SafeRelativePath, Sha256Hex, ThreadId};
use crate::provenance::ThreadOrigin;

/// Canonical persisted thread schema version.
pub const CURRENT_SCHEMA_VERSION: u32 = 1;

/// Minimal 2-state feedback lifecycle (`DESIGN.md §3.2`).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS,
)]
#[serde(rename_all = "snake_case")]
pub enum FeedbackStatus {
    Open,
    Resolved,
}

impl FeedbackStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Resolved => "resolved",
        }
    }
}

/// Comment author kind (`user` vs `agent`).
#[derive(
    Debug,
    Clone,
    Copy,
    Default,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    Hash,
    Serialize,
    Deserialize,
    JsonSchema,
    TS,
)]
#[serde(rename_all = "snake_case")]
pub enum AuthorKind {
    #[default]
    User,
    Agent,
}

impl AuthorKind {
    pub const fn is_user(self) -> bool {
        matches!(self, Self::User)
    }

    pub const fn is_agent(self) -> bool {
        matches!(self, Self::Agent)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Agent => "agent",
        }
    }
}

impl fmt::Display for AuthorKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Chronological entry in a feedback thread's comment log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommentMessage {
    pub id: MessageId,
    pub author: AuthorKind,
    pub body: String,
    pub created_at: DateTime<Utc>,
    /// Text of a PDF annotation, whose author the thread's `origin` names, rather than words
    /// written here; only the annotation import sets it (`DESIGN.md §3.5`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub imported: bool,
    /// Fields this version does not know, kept so that rewriting the comment preserves them.
    #[serde(flatten, skip_serializing_if = "serde_json::Map::is_empty")]
    #[schemars(skip)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl CommentMessage {
    pub fn validate(&self) -> Result<(), ValidationError> {
        if self.body.trim().is_empty() {
            return Err(ValidationError::field(
                "comments.body",
                "comment body must not be empty",
            ));
        }
        Ok(())
    }
}

/// Canonical feedback thread, persisted as `threads/<uuid>.json` in the workspace's store.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct FeedbackItem {
    pub schema_version: u32,
    pub id: ThreadId,
    pub status: FeedbackStatus,
    /// `true` while the thread is resolved and the agent has acted on it since the user last
    /// resolved it; such threads wait for the user to accept (resolve) or reopen them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub awaiting_review: bool,
    #[serde(default, skip_serializing_if = "ThreadOrigin::is_local")]
    #[ts(as = "Option<ThreadOrigin>", optional)]
    pub origin: ThreadOrigin,
    /// Imported and not yet kept by the user; hidden from agents (`DESIGN.md §3.5`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub incoming: bool,
    pub anchor: ArtifactAnchor,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_hints: Vec<SourceHint>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Non-empty, ordered chronologically.
    pub comments: Vec<CommentMessage>,
    /// The commented text file as it was when the comment was written; absent for threads on
    /// binary artifacts without a text source, and for threads written before it existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline: Option<TextBaseline>,
    /// Fields this version does not know (written by a newer version), kept so that rewriting
    /// the thread preserves them.
    #[serde(flatten, skip_serializing_if = "serde_json::Map::is_empty")]
    #[schemars(skip)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// A text file's content at one moment, stored by `sha256` in the workspace's store, with the
/// commented lines in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct TextBaseline {
    pub path: SafeRelativePath,
    pub sha256: Sha256Hex,
    pub lines: LineSpan,
}

impl FeedbackItem {
    /// The text file a comment is about and the commented lines in it: the target when it is
    /// text, else the best source hint (such as the `.tex` behind a PDF).
    pub fn commented_text_file(&self) -> Option<(&SafeRelativePath, LineSpan)> {
        let target = &self.anchor.target;
        if let Some(path) = target.path().filter(|_| target.media_type().is_textual()) {
            let lines = self.anchor.selector.lines().unwrap_or(LineSpan::new(1, 1));
            return Some((path, LineSpan::new(lines.start_line, lines.end_line)));
        }
        self.source_hints
            .iter()
            .min_by_key(|hint| hint.confidence)
            .map(|hint| (&hint.path, LineSpan::new(hint.lines.start_line, hint.lines.end_line)))
    }

    /// Validates structural, anchor, and chronological comment invariants.
    pub fn validate(&self) -> Result<(), DomainError> {
        if self.schema_version != CURRENT_SCHEMA_VERSION {
            return Err(DomainError::validation_field(
                "schema_version",
                format!(
                    "unsupported schema_version {}; expected {CURRENT_SCHEMA_VERSION}",
                    self.schema_version
                ),
            ));
        }

        if self.awaiting_review && self.status != FeedbackStatus::Resolved {
            return Err(DomainError::validation_field(
                "awaiting_review",
                "only resolved threads can await review",
            ));
        }

        self.anchor.validate()?;
        for hint in &self.source_hints {
            hint.validate()?;
        }

        if self.comments.is_empty() {
            return Err(DomainError::validation_field(
                "comments",
                "thread must contain at least one comment",
            ));
        }

        let mut seen_ids = HashSet::with_capacity(self.comments.len());
        for msg in &self.comments {
            msg.validate()?;
            if !seen_ids.insert(msg.id) {
                return Err(DomainError::validation_field(
                    "comments",
                    format!("duplicate comment message id `{}`", msg.id),
                ));
            }
        }

        for pair in self.comments.windows(2) {
            if pair[0].created_at > pair[1].created_at {
                return Err(DomainError::validation_field(
                    "comments",
                    "comments must be ordered chronologically (non-decreasing created_at)",
                ));
            }
        }

        if self.updated_at < self.created_at {
            return Err(DomainError::validation_field(
                "updated_at",
                "updated_at must be >= created_at",
            ));
        }

        if let Some(first) = self.comments.first() {
            if first.created_at < self.created_at {
                return Err(DomainError::validation_field(
                    "comments",
                    "initial comment timestamp precedes thread created_at",
                ));
            }
        }

        if let Some(last) = self.comments.last() {
            if self.updated_at < last.created_at {
                return Err(DomainError::validation_field(
                    "updated_at",
                    "updated_at precedes last comment timestamp",
                ));
            }
        }

        Ok(())
    }

    /// Computes canonical LF-serialized content-hash `etag` for optimistic concurrency.
    pub fn compute_etag(&self) -> Result<Sha256Hex, DomainError> {
        let mut json = serde_json::to_string_pretty(self).map_err(|err| {
            DomainError::validation(format!("failed to serialize feedback item: {err}"))
        })?;
        json.push('\n');
        Ok(Sha256Hex::hash_bytes(json.as_bytes()))
    }
}
