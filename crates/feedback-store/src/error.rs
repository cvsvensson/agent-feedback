use std::path::PathBuf;
use std::time::Duration;

use feedback_domain::{DomainError, FeedbackItem, Sha256Hex, ThreadId};
use thiserror::Error;

/// Errors returned by the `feedback-store` persistence layer.
#[derive(Debug, Error)]
pub enum StoreError {
    #[error(transparent)]
    Domain(#[from] DomainError),

    #[error("etag mismatch for thread `{thread_id}`: expected `{expected_etag}`, actual `{actual_etag}`")]
    EtagConflict {
        thread_id: ThreadId,
        expected_etag: Sha256Hex,
        actual_etag: Sha256Hex,
        current_item: Box<FeedbackItem>,
    },

    #[error("timed out waiting {}ms for exclusive lock on `{}`", timeout.as_millis(), path.display())]
    LockTimeout { path: PathBuf, timeout: Duration },

    #[error("thread file `{}` is corrupt: {reason}", path.display())]
    CorruptThreadFile { path: PathBuf, reason: String },

    #[error("failed to {operation} `{}`: {source}", path.display())]
    Io {
        operation: &'static str,
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
}

impl StoreError {
    pub fn io(operation: &'static str, path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Self::Io {
            operation,
            path: path.into(),
            source,
        }
    }

    /// Maps store errors to deterministic CLI exit codes (`DESIGN.md §7.2`):
    /// - `1`: I/O, serialization, or internal error
    /// - `2`..=`5`: Domain errors
    /// - `4`: ETag conflict
    /// - `6`: Lock timeout
    pub const fn exit_code(&self) -> u8 {
        match self {
            Self::Domain(err) => err.exit_code(),
            Self::EtagConflict { .. } => 4,
            Self::LockTimeout { .. } => 6,
            Self::CorruptThreadFile { .. } | Self::Io { .. } | Self::Serialization(_) => 1,
        }
    }
}
