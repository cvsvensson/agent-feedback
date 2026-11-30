//! Application facade (`FeedbackService`), path-jailing, artifact discovery, and live event bus.

pub mod error;
pub mod paths;
mod pdf_sync;
pub mod providers;
pub mod reanchor;
pub mod service;
pub mod watcher;

pub use error::AppError;
pub use paths::{
    classify_workspace_media_type, mime_type_for_path, resolve_jailed_path,
    resolve_untrusted_workspace_path, url_encode,
};
pub use providers::{GitProvider, NoopGitProvider, NoopSourceResolver, SourceResolver};
pub use reanchor::{AnchorReconciler, BaselineAnchorReconciler, CachedArtifactFile};
pub use service::{DoctorReport, FeedbackService, InitReport, ServiceConfig};
pub use watcher::WatcherHandle;
