#![forbid(unsafe_code)]
//! Application facade (`FeedbackService`), path-jailing, artifact discovery, and live event bus.

pub mod error;
pub mod paths;
mod pdf_sync;
pub mod providers;
pub mod service;
pub mod watcher;

pub use error::AppError;
pub use paths::{
    classify_workspace_media_type, mime_type_for_path, resolve_jailed_path,
    resolve_untrusted_workspace_path, url_encode,
};
pub use providers::{GitProvider, SourceHintProvider};
pub use service::{DoctorReport, FeedbackService, ServiceConfig};
pub use watcher::WatcherHandle;

use std::sync::{Mutex, MutexGuard, PoisonError};

/// Locks `mutex` even if an earlier holder panicked: the watcher catches panics, and the
/// guarded caches stay usable after one.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
