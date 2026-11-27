use std::collections::{BTreeSet, HashSet};

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::anchor::{ArtifactAnchor, SourceHint};
use crate::error::{DomainError, ValidationError};
use crate::primitives::{MessageId, SafeRelativePath, Sha256Hex, ThreadId};

/// Canonical persisted thread schema version.
pub const CURRENT_SCHEMA_VERSION: u32 = 1;

/// 4-state verification lifecycle (`DESIGN.md §3.2, §3.4`).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS,
)]
#[serde(rename_all = "snake_case")]
pub enum FeedbackStatus {
    Open,
    NeedsClarification,
    Addressed,
    Resolved,
}

/// Optional review severity tag.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS,
)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Blocking,
    Major,
    Minor,
    Nit,
    Question,
}

/// Role of a human participant in a collaborative review.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum HumanRole {
    Author,
    Collaborator,
}

/// Thread/message actor (`Human` vs `Agent`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Author {
    Human {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        email: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<HumanRole>,
    },
    Agent {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
}

impl Author {
    pub fn human(name: impl Into<String>) -> Self {
        Self::Human {
            name: name.into(),
            email: None,
            role: None,
        }
    }

    pub fn agent(name: impl Into<String>) -> Self {
        Self::Agent {
            name: name.into(),
            model: None,
            session_id: None,
        }
    }

    pub const fn is_human(&self) -> bool {
        matches!(self, Self::Human { .. })
    }

    pub const fn is_agent(&self) -> bool {
        matches!(self, Self::Agent { .. })
    }

    pub fn display_name(&self) -> &str {
        match self {
            Self::Human { name, .. } | Self::Agent { name, .. } => name,
        }
    }

    pub fn actor_label(&self) -> String {
        match self {
            Self::Human { name, .. } => format!("human:{name}"),
            Self::Agent { name, .. } => format!("agent:{name}"),
        }
    }

    pub fn validate(&self) -> Result<(), ValidationError> {
        if self.display_name().trim().is_empty() {
            return Err(ValidationError::field(
                "author.name",
                "author name must not be empty",
            ));
        }
        Ok(())
    }
}

/// Disposition chosen when resolving a feedback thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ResolutionDisposition {
    Fixed,
    WontFix,
    Obsolete,
    Duplicate,
}

/// Metadata recorded when an actor marks a thread as `Addressed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AddressedInfo {
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_sha256: Option<Sha256Hex>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_touched: Vec<SafeRelativePath>,
    pub addressed_by: Author,
    pub addressed_at: DateTime<Utc>,
}

impl AddressedInfo {
    pub fn validate(&self) -> Result<(), ValidationError> {
        if self.summary.trim().is_empty() {
            return Err(ValidationError::field(
                "addressed.summary",
                "addressed summary must not be empty",
            ));
        }
        if let Some(oid) = &self.commit_oid {
            if oid.trim().is_empty() {
                return Err(ValidationError::field(
                    "addressed.commit_oid",
                    "commit_oid must not be empty when present",
                ));
            }
        }
        self.addressed_by.validate()?;
        Ok(())
    }
}

/// Metadata recorded when a human (or explicitly permitted agent) resolves a thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ResolvedInfo {
    pub disposition: ResolutionDisposition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub resolved_by: Author,
    pub resolved_at: DateTime<Utc>,
}

impl ResolvedInfo {
    pub fn validate(&self) -> Result<(), ValidationError> {
        self.resolved_by.validate()?;
        Ok(())
    }
}

/// Event kind carried inside a `ThreadMessage`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MessageKind {
    Comment {
        body: String,
    },
    ClarificationRequested {
        question: String,
    },
    Addressed {
        info: AddressedInfo,
    },
    Resolved {
        info: ResolvedInfo,
    },
    Reopened {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

impl MessageKind {
    pub fn validate(&self) -> Result<(), ValidationError> {
        match self {
            Self::Comment { body } => {
                if body.trim().is_empty() {
                    return Err(ValidationError::field(
                        "messages.body",
                        "comment body must not be empty",
                    ));
                }
                Ok(())
            }
            Self::ClarificationRequested { question } => {
                if question.trim().is_empty() {
                    return Err(ValidationError::field(
                        "messages.question",
                        "clarification question must not be empty",
                    ));
                }
                Ok(())
            }
            Self::Addressed { info } => info.validate(),
            Self::Resolved { info } => info.validate(),
            Self::Reopened { .. } => Ok(()),
        }
    }
}

/// Immutable chronological entry in a feedback thread's message log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ThreadMessage {
    pub id: MessageId,
    pub author: Author,
    pub created_at: DateTime<Utc>,
    pub kind: MessageKind,
}

impl ThreadMessage {
    pub fn validate(&self) -> Result<(), ValidationError> {
        self.author.validate()?;
        self.kind.validate()?;
        Ok(())
    }
}

/// Canonical feedback thread persisted per UUID at `.agent-feedback/threads/<uuid>.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct FeedbackItem {
    pub schema_version: u32,
    pub id: ThreadId,
    pub status: FeedbackStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<Severity>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub tags: BTreeSet<String>,

    pub anchor: ArtifactAnchor,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_hints: Vec<SourceHint>,

    pub created_by: Author,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,

    /// Present iff status == Addressed (full history preserved in `messages`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub addressed: Option<AddressedInfo>,
    /// Present iff status == Resolved (full history preserved in `messages`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved: Option<ResolvedInfo>,
    /// Soft-delete tombstone so offline `import` bundles never resurrect deleted items.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<DateTime<Utc>>,

    /// Non-empty, ordered chronologically.
    pub messages: Vec<ThreadMessage>,
}

impl FeedbackItem {
    /// Validates structural, anchor, status-metadata, and message-log invariants.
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

        self.created_by.validate()?;
        self.anchor.validate()?;
        for hint in &self.source_hints {
            hint.validate()?;
        }

        if self.messages.is_empty() {
            return Err(DomainError::validation_field(
                "messages",
                "thread must contain at least one message",
            ));
        }

        let mut seen_ids = HashSet::with_capacity(self.messages.len());
        for msg in &self.messages {
            msg.validate()?;
            if !seen_ids.insert(msg.id) {
                return Err(DomainError::validation_field(
                    "messages",
                    format!("duplicate message id `{}`", msg.id),
                ));
            }
        }

        for pair in self.messages.windows(2) {
            if pair[0].created_at > pair[1].created_at {
                return Err(DomainError::validation_field(
                    "messages",
                    "messages must be ordered chronologically (non-decreasing created_at)",
                ));
            }
        }

        if self.updated_at < self.created_at {
            return Err(DomainError::validation_field(
                "updated_at",
                "updated_at must be >= created_at",
            ));
        }

        if let Some(first) = self.messages.first() {
            if first.created_at < self.created_at {
                return Err(DomainError::validation_field(
                    "messages",
                    "initial message timestamp precedes thread created_at",
                ));
            }
        }

        if let Some(last) = self.messages.last() {
            if self.updated_at < last.created_at {
                return Err(DomainError::validation_field(
                    "updated_at",
                    "updated_at precedes last message timestamp",
                ));
            }
        }

        let is_addressed = self.status == FeedbackStatus::Addressed;
        if self.addressed.is_some() != is_addressed {
            return Err(DomainError::validation_field(
                "addressed",
                "addressed metadata must be present iff status == addressed",
            ));
        }
        if let Some(info) = &self.addressed {
            info.validate()?;
        }

        let is_resolved = self.status == FeedbackStatus::Resolved;
        if self.resolved.is_some() != is_resolved {
            return Err(DomainError::validation_field(
                "resolved",
                "resolved metadata must be present iff status == resolved",
            ));
        }
        if let Some(info) = &self.resolved {
            info.validate()?;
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
