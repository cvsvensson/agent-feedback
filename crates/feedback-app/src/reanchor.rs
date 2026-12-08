use std::collections::HashMap;
use std::path::Path;

use feedback_domain::{AnchorResolution, FeedbackItem};
use feedback_git::{CachedArtifactBytes, GitAnchorReconciler};

/// Live drift detection and re-anchoring (`DESIGN.md §4.2`); never changes the stored thread.
/// `file_cache` shares file reads across the threads of one listing.
pub trait AnchorReconciler: Send + Sync {
    fn resolve(
        &self,
        canonical_workspace_root: &Path,
        item: &FeedbackItem,
        file_cache: &mut HashMap<String, Option<CachedArtifactBytes>>,
    ) -> Option<AnchorResolution>;
}

impl AnchorReconciler for GitAnchorReconciler {
    fn resolve(
        &self,
        canonical_workspace_root: &Path,
        item: &FeedbackItem,
        file_cache: &mut HashMap<String, Option<CachedArtifactBytes>>,
    ) -> Option<AnchorResolution> {
        Some(GitAnchorReconciler::resolve(
            self,
            canonical_workspace_root,
            item,
            file_cache,
        ))
    }
}
