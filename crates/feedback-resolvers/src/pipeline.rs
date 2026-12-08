use std::path::Path;
use std::sync::{Arc, OnceLock};

use feedback_domain::{ArtifactAnchor, ArtifactTarget, SafeRelativePath, Sha256Hex, SourceHint};
use parking_lot::Mutex;

use crate::error::ResolverError;
use crate::heuristic::HeuristicTextResolver;
use crate::markdown_resolver::{MarkdownDomResolver, MarkdownQuartoResolver};
use crate::synctex::{SyncTeXResolver, SyncTexIndex};
use crate::typst_resolver::{ParsedTypstFile, TypstResolver};
use crate::util::{
    canonicalize_workspace_root, hash_workspace_file, jail_external_or_rel_path,
    resolve_jailed_path,
};

/// Layer 1 source-tracing resolver contract (`DESIGN.md §5`).
pub trait SourceResolver: Send + Sync {
    fn name(&self) -> &'static str;

    /// Resolves `anchor`, reusing what earlier anchors on the same artifact parsed into `scratch`.
    fn resolve(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
        scratch: &ArtifactScratch,
    ) -> Result<Vec<SourceHint>, ResolverError>;
}

/// Sources the resolvers parsed for one artifact, so that resolving many anchors on it (such as
/// the annotations of an imported PDF) parses them once.
#[derive(Default)]
pub struct ArtifactScratch {
    pub(crate) synctex: OnceLock<Option<SyncTexIndex>>,
    pub(crate) typst: OnceLock<Vec<ParsedTypstFile>>,
}

type ArtifactKey = (Sha256Hex, SafeRelativePath);

/// Source-tracing pipeline that runs resolvers tier by tier and returns the hints of the first
/// tier that finds any.
pub struct ResolverPipeline {
    tiers: Vec<Vec<Box<dyn SourceResolver>>>,
    /// Kept for the most recent artifact only, as it can be large.
    scratch: Mutex<Option<(ArtifactKey, Arc<ArtifactScratch>)>>,
}

impl Default for ResolverPipeline {
    fn default() -> Self {
        Self::default_pipeline()
    }
}

impl ResolverPipeline {
    /// A tier runs only when the ones before it found nothing: source maps written by the
    /// renderer first, then format-aware source matching, then a plain search for the quote.
    pub fn default_pipeline() -> Self {
        Self {
            tiers: vec![
                vec![
                    Box::new(MarkdownDomResolver::new()),
                    Box::new(SyncTeXResolver::new()),
                ],
                vec![
                    Box::new(TypstResolver::new()),
                    Box::new(MarkdownQuartoResolver::new()),
                ],
                vec![Box::new(HeuristicTextResolver::new())],
            ],
            scratch: Mutex::new(None),
        }
    }

    /// The hints of the first tier that finds any, most confident first.
    pub fn resolve_hints(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Vec<SourceHint> {
        let scratch = match artifact_key(workspace_root, &anchor.target) {
            Some(key) => self.scratch_for(key),
            None => Arc::default(),
        };
        for tier in &self.tiers {
            let mut hints: Vec<SourceHint> = tier
                .iter()
                .filter_map(|resolver| resolver.resolve(workspace_root, anchor, &scratch).ok())
                .flatten()
                .collect();
            if !hints.is_empty() {
                hints.sort_by(|a, b| {
                    a.confidence
                        .cmp(&b.confidence)
                        .then_with(|| a.path.cmp(&b.path))
                        .then_with(|| a.lines.start_line.cmp(&b.lines.start_line))
                });
                return hints;
            }
        }
        Vec::new()
    }

    fn scratch_for(&self, key: ArtifactKey) -> Arc<ArtifactScratch> {
        let mut slot = self.scratch.lock();
        match &*slot {
            Some((k, scratch)) if *k == key => scratch.clone(),
            _ => {
                let scratch = Arc::new(ArtifactScratch::default());
                *slot = Some((key, scratch.clone()));
                scratch
            }
        }
    }
}

fn artifact_key(workspace_root: &Path, target: &ArtifactTarget) -> Option<ArtifactKey> {
    let canonical_root = canonicalize_workspace_root(workspace_root).ok()?;
    match target {
        ArtifactTarget::WorkspaceFile { path, sha256, .. } => {
            let abs = resolve_jailed_path(&canonical_root, path).ok()?;
            let artifact_sha = sha256
                .clone()
                .or_else(|| hash_workspace_file(&abs))?;

            // Sidecar digests make editing `.synctex.gz`/`.typ`/`.md` discard the parsed scratch.
            let mut composite = artifact_sha.as_str().as_bytes().to_vec();
            if let (Some(dir), Some(stem)) = (abs.parent(), abs.file_stem().and_then(|s| s.to_str())) {
                for suffix in ["synctex.gz", "synctex", "typ", "qmd", "md"] {
                    let name = format!("{stem}.{suffix}");
                    let sidecar = jail_external_or_rel_path(&canonical_root, dir, &name)
                        .and_then(|rel| resolve_jailed_path(&canonical_root, &rel).ok());
                    if let Some(sidecar_sha) = sidecar.and_then(|p| hash_workspace_file(&p)) {
                        composite.extend_from_slice(sidecar_sha.as_str().as_bytes());
                    }
                }
            }
            let effective_sha = Sha256Hex::hash_bytes(&composite);
            Some((effective_sha, path.clone()))
        }
        ArtifactTarget::ExternalArtifact { sha256, .. } => {
            let placeholder = SafeRelativePath::new("_external").ok()?;
            Some((sha256.clone(), placeholder))
        }
        ArtifactTarget::GitDiffEntry {
            new_path,
            new_sha256: Some(sha),
            ..
        } => Some((sha.clone(), new_path.clone())),
        ArtifactTarget::GitDiffEntry { .. } => None,
    }
}
