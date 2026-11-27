use crate::item::FeedbackStatus;
use crate::primitives::{Sha256Hex, ThreadId};
use thiserror::Error;

/// Structural or value validation failure on a domain object.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error(
    "validation error{}: {message}",
    field.as_deref().map(|f| format!(" on `{f}`")).unwrap_or_default()
)]
pub struct ValidationError {
    pub field: Option<String>,
    pub message: String,
}

impl ValidationError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            field: None,
            message: message.into(),
        }
    }

    pub fn field(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            field: Some(field.into()),
            message: message.into(),
        }
    }
}

/// Canonical domain error enum mapped directly to CLI exit codes (`DESIGN.md §7.2`).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DomainError {
    #[error("{0}")]
    Validation(#[from] ValidationError),

    #[error("short ID `{prefix}` is too short (minimum {min_len} hex characters required)")]
    ShortIdTooShort { prefix: String, min_len: usize },

    #[error("{entity} `{id}` was not found")]
    NotFound { entity: String, id: String },

    #[error("short ID `{prefix}` is ambiguous; matching IDs: {}", candidates.join(", "))]
    ShortIdAmbiguous {
        prefix: String,
        candidates: Vec<String>,
    },

    #[error("etag mismatch for thread `{thread_id}`: expected `{expected}`, actual `{actual}`")]
    EtagConflict {
        thread_id: ThreadId,
        expected: Sha256Hex,
        actual: Sha256Hex,
    },

    #[error("invalid state transition from `{from:?}` via `{action}` by {actor}: {reason}")]
    InvalidStateTransition {
        from: FeedbackStatus,
        action: String,
        actor: String,
        reason: String,
    },

    #[error("unauthorized actor {actor} for `{action}`: {reason}")]
    UnauthorizedActor {
        action: String,
        actor: String,
        reason: String,
    },
}

impl DomainError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self::Validation(ValidationError::new(message))
    }

    pub fn validation_field(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Validation(ValidationError::field(field, message))
    }

    /// Maps domain errors to deterministic CLI exit codes per `DESIGN.md §7.2`:
    /// - `2`: Validation / usage error
    /// - `3`: Not found / ambiguous short ID
    /// - `4`: ETag optimistic concurrency conflict
    /// - `5`: Invalid state transition / unauthorized actor
    pub const fn exit_code(&self) -> u8 {
        match self {
            Self::Validation(_) | Self::ShortIdTooShort { .. } => 2,
            Self::NotFound { .. } | Self::ShortIdAmbiguous { .. } => 3,
            Self::EtagConflict { .. } => 4,
            Self::InvalidStateTransition { .. } | Self::UnauthorizedActor { .. } => 5,
        }
    }

    pub const fn error_code(&self) -> &'static str {
        match self {
            Self::Validation(_) => "validation_error",
            Self::ShortIdTooShort { .. } => "short_id_too_short",
            Self::NotFound { .. } => "not_found",
            Self::ShortIdAmbiguous { .. } => "short_id_ambiguous",
            Self::EtagConflict { .. } => "etag_conflict",
            Self::InvalidStateTransition { .. } => "invalid_state_transition",
            Self::UnauthorizedActor { .. } => "unauthorized_actor",
        }
    }
}
