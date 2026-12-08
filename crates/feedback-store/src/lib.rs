#![forbid(unsafe_code)]
//! Per-thread disk store, advisory locks, etag CAS, and content-addressed PNG blob storage.

pub mod blobs;
pub mod error;
pub mod layout;
pub mod store;

pub use blobs::{BlobStore, MAX_BLOB_BYTES, MAX_BLOB_DIMENSION, MAX_TEXT_BLOB_BYTES};
pub use error::StoreError;
pub use layout::{default_data_dir, StoreLayout, DATA_DIR_ENV};
pub use store::{
    serialize_thread_pretty, DiskFeedbackStore, FeedbackStore, StoredThread, DEFAULT_LOCK_TIMEOUT,
};
