use feedback_domain::{DomainError, ValidationError};
use thiserror::Error;

/// Errors returned by [`crate::CliGitProvider`] and Git-backed re-anchoring helpers.
#[derive(Debug, Error)]
pub enum GitError {
    #[error("git command failed: {0}")]
    CommandFailed(String),

    #[error("failed to execute git: {0}")]
    Io(#[from] std::io::Error),

    #[error("invalid diff target: {0}")]
    InvalidTarget(String),

    #[error("path `{0}` is invalid or escapes workspace root")]
    InvalidPath(String),

    #[error(transparent)]
    Domain(#[from] DomainError),
}

impl From<ValidationError> for GitError {
    fn from(err: ValidationError) -> Self {
        Self::Domain(DomainError::Validation(err))
    }
}
