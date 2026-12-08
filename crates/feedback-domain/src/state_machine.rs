use chrono::{DateTime, Utc};

use crate::anchor::{ArtifactAnchor, SourceHint};
use crate::error::DomainError;
use crate::item::{
    AuthorKind, CommentMessage, FeedbackItem, FeedbackStatus, CURRENT_SCHEMA_VERSION,
};
use crate::primitives::{MessageId, ThreadId};
use crate::provenance::ThreadOrigin;

impl FeedbackItem {
    /// Creates a new `open` feedback thread with one initial comment (`DESIGN.md §3.2`).
    pub fn create(
        anchor: ArtifactAnchor,
        body: String,
        author: AuthorKind,
        source_hints: Vec<SourceHint>,
        now: DateTime<Utc>,
    ) -> Result<Self, DomainError> {
        Self::create_with_ids(
            ThreadId::new(),
            MessageId::new(),
            anchor,
            body,
            author,
            source_hints,
            now,
        )
    }

    /// Creates a new `open` feedback thread using explicit IDs (for deterministic tests/fixtures).
    pub fn create_with_ids(
        id: ThreadId,
        message_id: MessageId,
        anchor: ArtifactAnchor,
        body: String,
        author: AuthorKind,
        source_hints: Vec<SourceHint>,
        now: DateTime<Utc>,
    ) -> Result<Self, DomainError> {
        anchor.validate()?;
        for hint in &source_hints {
            hint.validate()?;
        }
        if body.trim().is_empty() {
            return Err(DomainError::validation_field(
                "body",
                "initial feedback comment body must not be empty",
            ));
        }

        let item = Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            id,
            status: FeedbackStatus::Open,
            awaiting_review: false,
            origin: ThreadOrigin::Local,
            incoming: false,
            anchor,
            source_hints,
            created_at: now,
            updated_at: now,
            comments: vec![CommentMessage {
                id: message_id,
                author,
                body,
                created_at: now,
                imported: false,
                extra: Default::default(),
            }],
            baseline: None,
            extra: Default::default(),
        };
        item.validate()?;
        Ok(item)
    }

    /// Appends a comment to the thread.
    ///
    /// On a `resolved` thread, a `user` reply reopens it and an `agent` reply puts it back
    /// up for review (`DESIGN.md §3.2`).
    pub fn reply(
        &mut self,
        body: String,
        author: AuthorKind,
        now: DateTime<Utc>,
    ) -> Result<(), DomainError> {
        self.ensure_monotonic_timestamp(now)?;
        if body.trim().is_empty() {
            return Err(DomainError::validation_field(
                "body",
                "reply comment body must not be empty",
            ));
        }

        self.comments.push(CommentMessage {
            id: MessageId::new(),
            author,
            body,
            created_at: now,
            imported: false,
            extra: Default::default(),
        });
        if self.status == FeedbackStatus::Resolved {
            match author {
                AuthorKind::User => {
                    self.status = FeedbackStatus::Open;
                    self.awaiting_review = false;
                }
                AuthorKind::Agent => self.awaiting_review = true,
            }
        }
        self.updated_at = now;
        self.validate()?;
        Ok(())
    }

    /// Marks the thread as `resolved` (allowed for both `user` and `agent`). Resolving as
    /// `agent` leaves it awaiting user review; resolving as `user` accepts it.
    ///
    /// If `reply` is `Some(text)` with non-whitespace content, appends it as a comment first.
    pub fn resolve(
        &mut self,
        reply: Option<String>,
        author: AuthorKind,
        now: DateTime<Utc>,
    ) -> Result<(), DomainError> {
        self.ensure_monotonic_timestamp(now)?;
        if let Some(text) = reply.filter(|s| !s.trim().is_empty()) {
            self.comments.push(CommentMessage {
                id: MessageId::new(),
                author,
                body: text,
                created_at: now,
                imported: false,
                extra: Default::default(),
            });
        }
        self.status = FeedbackStatus::Resolved;
        self.awaiting_review = author.is_agent();
        self.updated_at = now;
        self.validate()?;
        Ok(())
    }

    /// Reopens a thread to `open`.
    ///
    /// If `reply` is `Some(text)` with non-whitespace content, appends it as a comment first.
    pub fn reopen(
        &mut self,
        reply: Option<String>,
        author: AuthorKind,
        now: DateTime<Utc>,
    ) -> Result<(), DomainError> {
        self.ensure_monotonic_timestamp(now)?;
        if let Some(text) = reply.filter(|s| !s.trim().is_empty()) {
            self.comments.push(CommentMessage {
                id: MessageId::new(),
                author,
                body: text,
                created_at: now,
                imported: false,
                extra: Default::default(),
            });
        }
        self.status = FeedbackStatus::Open;
        self.awaiting_review = false;
        self.updated_at = now;
        self.validate()?;
        Ok(())
    }

    fn ensure_monotonic_timestamp(&self, now: DateTime<Utc>) -> Result<(), DomainError> {
        if now < self.updated_at {
            return Err(DomainError::validation_field(
                "created_at",
                "transition timestamp must not precede thread updated_at",
            ));
        }
        if let Some(last) = self.comments.last() {
            if now < last.created_at {
                return Err(DomainError::validation_field(
                    "created_at",
                    "transition timestamp must not precede last comment timestamp",
                ));
            }
        }
        Ok(())
    }
}
