//! Idempotent collaborator delta patch importer (`FeedbackPatchBundle`), scheduled for Task 3B.

use feedback_domain::{FeedbackPatchBundle, ImportReport};

use crate::error::StoreError;

/// Hook trait allowing Task 3B's idempotent importer to plug into `FeedbackStore` without refactoring.
pub trait PatchImporter: Send + Sync {
    fn import_bundle(&self, bundle: &FeedbackPatchBundle) -> Result<ImportReport, StoreError>;
}
