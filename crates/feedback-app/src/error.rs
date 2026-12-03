use feedback_domain::{DomainError, FeedbackDetail, ValidationError};
use feedback_git::GitError;
use feedback_store::StoreError;
use thiserror::Error;

/// Application-layer error returned by [`crate::FeedbackService`].
#[derive(Debug, Error)]
pub enum AppError {
    #[error(transparent)]
    Domain(#[from] DomainError),

    #[error("path `{path}` escapes workspace root")]
    PathEscape { path: String },

    #[error("{entity} `{id}` was not found")]
    NotFound { entity: String, id: String },

    #[error(
        "etag conflict for thread `{}` (actual `{}`)",
        detail.item.id,
        detail.etag
    )]
    EtagConflict { detail: Box<FeedbackDetail> },

    #[error("lock timeout: {0}")]
    LockTimeout(String),

    #[error(transparent)]
    Store(StoreError),

    #[error("unsupported operation: {0}")]
    Unsupported(String),

    #[error("internal error: {0}")]
    Internal(String),
}

impl AppError {
    pub fn from_store(
        err: StoreError,
        resolve_conflict_detail: impl FnOnce(feedback_domain::FeedbackItem, feedback_domain::Sha256Hex) -> FeedbackDetail,
    ) -> Self {
        match err {
            StoreError::Domain(d) => Self::Domain(d),
            StoreError::LockTimeout { .. } => Self::LockTimeout(err.to_string()),
            StoreError::EtagConflict {
                actual_etag,
                current_item,
                ..
            } => Self::EtagConflict {
                detail: Box::new(resolve_conflict_detail(*current_item, actual_etag)),
            },
            other => Self::Store(other),
        }
    }

    pub fn not_found(entity: impl Into<String>, id: impl Into<String>) -> Self {
        Self::NotFound {
            entity: entity.into(),
            id: id.into(),
        }
    }

    /// Stable machine-readable error code reported by the CLI and MCP.
    pub const fn error_code(&self) -> &'static str {
        match self {
            Self::Domain(err) => err.error_code(),
            Self::PathEscape { .. } => "path_escape",
            Self::NotFound { .. } => "not_found",
            Self::EtagConflict { .. } => "etag_conflict",
            Self::LockTimeout(_) => "lock_timeout",
            Self::Unsupported(_) => "unsupported",
            Self::Store(err) => match err {
                StoreError::Domain(err) => err.error_code(),
                StoreError::EtagConflict { .. } => "etag_conflict",
                StoreError::LockTimeout { .. } => "lock_timeout",
                StoreError::CorruptThreadFile { .. }
                | StoreError::Io { .. }
                | StoreError::Serialization(_) => "internal_error",
            },
            Self::Internal(_) => "internal_error",
        }
    }

    /// Maps application errors to deterministic CLI exit codes (`DESIGN.md §7.2`).
    pub const fn exit_code(&self) -> u8 {
        match self {
            Self::Domain(err) => err.exit_code(),
            Self::PathEscape { .. } => 2,
            Self::NotFound { .. } => 3,
            Self::EtagConflict { .. } => 4,
            Self::LockTimeout(_) => 6,
            Self::Store(err) => err.exit_code(),
            Self::Unsupported(_) | Self::Internal(_) => 1,
        }
    }
}

impl From<ValidationError> for AppError {
    fn from(err: ValidationError) -> Self {
        Self::Domain(DomainError::Validation(err))
    }
}

impl From<StoreError> for AppError {
    fn from(err: StoreError) -> Self {
        match err {
            StoreError::Domain(d) => Self::Domain(d),
            StoreError::LockTimeout { .. } => Self::LockTimeout(err.to_string()),
            other => Self::Store(other),
        }
    }
}

impl From<GitError> for AppError {
    fn from(err: GitError) -> Self {
        match err {
            GitError::Domain(d) => Self::Domain(d),
            GitError::InvalidPath(path) => Self::PathEscape { path },
            GitError::InvalidTarget(msg) => {
                Self::Domain(DomainError::validation_field("target", msg))
            }
            GitError::CommandFailed(msg) => Self::Internal(msg),
            GitError::Io(io_err) => Self::Internal(format!("git I/O error: {io_err}")),
        }
    }
}
