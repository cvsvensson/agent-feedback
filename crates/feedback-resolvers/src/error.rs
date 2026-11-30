use feedback_domain::{DomainError, ValidationError};
use thiserror::Error;

/// Errors produced during source-tracing resolver execution (`DESIGN.md §5`).
#[derive(Debug, Error)]
pub enum ResolverError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("path `{0}` is invalid or escapes workspace root")]
    InvalidPath(String),

    #[error("failed to parse `{path}`: {message}")]
    Parse { path: String, message: String },

    #[error(transparent)]
    Domain(#[from] DomainError),
}

impl From<ValidationError> for ResolverError {
    fn from(err: ValidationError) -> Self {
        Self::Domain(DomainError::Validation(err))
    }
}
