//! Extensible Layer 1 provider traits wired into [`crate::FeedbackService`].
//!
//! Wave R1's `feedback-git` and `feedback-resolvers` implement these traits and plug
//! directly into `FeedbackService` without coupling `feedback-app` to concrete toolchains.

use std::path::Path;

use feedback_domain::{
    ArtifactAnchor, ArtifactContent, ArtifactTarget, DiffBasis, GitDiffFileSummary, SourceHint,
};

use crate::error::AppError;

/// Layer 1 provider for local Git diff discovery and diff payload reading.
pub trait GitProvider: Send + Sync {
    /// Returns `true` if a real Git provider is installed.
    fn is_enabled(&self) -> bool {
        true
    }

    /// Returns the current `HEAD` commit OID if the workspace is a Git repository.
    fn head_oid(&self, canonical_workspace_root: &Path) -> Option<String> {
        let _ = canonical_workspace_root;
        None
    }

    /// Lists changed files for the requested comparison basis.
    fn list_diffs(
        &self,
        canonical_workspace_root: &Path,
        basis: Option<&DiffBasis>,
    ) -> Result<Vec<GitDiffFileSummary>, AppError>;

    /// Reads the structured diff payload (`ArtifactContent::Diff`) for a `GitDiffEntry`.
    fn read_diff(
        &self,
        canonical_workspace_root: &Path,
        target: &ArtifactTarget,
    ) -> Result<ArtifactContent, AppError>;
}

/// Default no-op [`GitProvider`] used before `feedback-git` is wired in.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopGitProvider;

impl GitProvider for NoopGitProvider {
    fn is_enabled(&self) -> bool {
        false
    }

    fn list_diffs(
        &self,
        _canonical_workspace_root: &Path,
        _basis: Option<&DiffBasis>,
    ) -> Result<Vec<GitDiffFileSummary>, AppError> {
        Ok(Vec::new())
    }

    fn read_diff(
        &self,
        _canonical_workspace_root: &Path,
        _target: &ArtifactTarget,
    ) -> Result<ArtifactContent, AppError> {
        Err(AppError::Unsupported(
            "Git diff reading requires feedback-git provider".to_string(),
        ))
    }
}

/// Layer 1 provider resolving inverse-search source hints (`file:line`) from rendered anchors.
pub trait SourceResolver: Send + Sync {
    fn resolve_hints(
        &self,
        canonical_workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Vec<SourceHint>;
}

/// Default no-op [`SourceResolver`] used before `feedback-resolvers` is wired in.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopSourceResolver;

impl SourceResolver for NoopSourceResolver {
    fn resolve_hints(
        &self,
        _canonical_workspace_root: &Path,
        _anchor: &ArtifactAnchor,
    ) -> Vec<SourceHint> {
        Vec::new()
    }
}

impl GitProvider for feedback_git::CliGitProvider {
    fn is_enabled(&self) -> bool {
        true
    }

    fn head_oid(&self, canonical_workspace_root: &Path) -> Option<String> {
        Self::head_oid(self, canonical_workspace_root)
    }

    fn list_diffs(
        &self,
        canonical_workspace_root: &Path,
        basis: Option<&DiffBasis>,
    ) -> Result<Vec<GitDiffFileSummary>, AppError> {
        Self::list_diffs(self, canonical_workspace_root, basis).map_err(AppError::from)
    }

    fn read_diff(
        &self,
        canonical_workspace_root: &Path,
        target: &ArtifactTarget,
    ) -> Result<ArtifactContent, AppError> {
        Self::read_diff(self, canonical_workspace_root, target).map_err(AppError::from)
    }
}

impl SourceResolver for feedback_resolvers::ResolverPipeline {
    fn resolve_hints(
        &self,
        canonical_workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Vec<SourceHint> {
        Self::resolve_hints(self, canonical_workspace_root, anchor)
    }
}
