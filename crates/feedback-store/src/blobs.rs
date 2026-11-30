//! Content-addressed PNG blob store (`.agent-feedback/blobs/<sha256>.png`).
//!
//! Full image decoding/validation and `gc` implementation are scheduled for Task 2B;
//! this module provides the shared trait and layout hooks so `feedback-app` and
//! `feedback-server` plug in cleanly without refactoring.

use std::path::PathBuf;

use feedback_domain::{BlobRef, Sha256Hex};

use crate::error::StoreError;
use crate::layout::StoreLayout;

/// Abstract content-addressed binary blob store interface implemented in Task 2B.
pub trait BlobStore: Send + Sync {
    fn blob_path(&self, sha256: &Sha256Hex) -> PathBuf;
    fn read_blob(&self, sha256: &Sha256Hex) -> Result<Vec<u8>, StoreError>;
    fn write_png_blob(&self, png_bytes: &[u8]) -> Result<BlobRef, StoreError>;
}

/// Resolves the canonical on-disk path for a content-addressed blob.
pub fn blob_file_path(layout: &StoreLayout, sha256: &Sha256Hex) -> PathBuf {
    layout.blob_path(sha256)
}
