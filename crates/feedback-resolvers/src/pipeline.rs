use std::collections::HashMap;
use std::num::NonZeroUsize;
use std::path::Path;
use std::sync::{Arc, OnceLock};

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, SafeRelativePath, Sha256Hex, SourceHint,
};
use lru::LruCache;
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

const DEFAULT_CACHE_CAPACITY: usize = 128;

/// Layer 1 source-tracing resolver contract (`DESIGN.md §5`).
pub trait SourceResolver: Send + Sync {
    fn name(&self) -> &'static str;
    fn priority(&self) -> u8;
    fn resolve(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Result<Vec<SourceHint>, ResolverError>;

    /// [`Self::resolve`], reusing what earlier anchors on the same artifact parsed into `scratch`.
    fn resolve_in(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
        _scratch: &ArtifactScratch,
    ) -> Result<Vec<SourceHint>, ResolverError> {
        self.resolve(workspace_root, anchor)
    }
}

/// Sources the resolvers parsed for one artifact, so that resolving many anchors on it (such as
/// the annotations of an imported PDF) parses them once.
#[derive(Default)]
pub struct ArtifactScratch {
    pub(crate) synctex: OnceLock<Option<SyncTexIndex>>,
    pub(crate) typst: OnceLock<Vec<ParsedTypstFile>>,
}

type SelectorCache = HashMap<String, Vec<SourceHint>>;
type ArtifactCacheKey = (Sha256Hex, SafeRelativePath);

/// Priority-ordered source-tracing pipeline with `(Sha256Hex, SafeRelativePath)` LRU caching.
pub struct ResolverPipeline {
    resolvers: Vec<Box<dyn SourceResolver>>,
    cache: Mutex<LruCache<ArtifactCacheKey, Arc<Mutex<SelectorCache>>>>,
    /// Kept for the most recent artifact only, as it can be large.
    scratch: Mutex<Option<(ArtifactCacheKey, Arc<ArtifactScratch>)>>,
}

impl Default for ResolverPipeline {
    fn default() -> Self {
        Self::default_pipeline()
    }
}

impl ResolverPipeline {
    /// Builds the default 5-resolver pipeline (`MarkdownDom`, `SyncTeX`, `Typst`, `MarkdownQuarto`, `Heuristic`).
    pub fn default_pipeline() -> Self {
        Self::with_resolvers(vec![
            Box::new(MarkdownDomResolver::new()),
            Box::new(SyncTeXResolver::new()),
            Box::new(TypstResolver::new()),
            Box::new(MarkdownQuartoResolver::new()),
            Box::new(HeuristicTextResolver::new()),
        ])
    }

    /// Builds a custom pipeline with explicit resolvers sorted ascending by `priority()`.
    pub fn with_resolvers(mut resolvers: Vec<Box<dyn SourceResolver>>) -> Self {
        resolvers.sort_by_key(|r| r.priority());
        Self {
            resolvers,
            cache: Mutex::new(LruCache::new(
                NonZeroUsize::new(DEFAULT_CACHE_CAPACITY).expect("non-zero cache capacity"),
            )),
            scratch: Mutex::new(None),
        }
    }

    /// Resolves source hints for `anchor`, caching results under `(Sha256Hex, SafeRelativePath)`.
    pub fn resolve_hints(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
    ) -> Vec<SourceHint> {
        let selector_key = selector_cache_key(&anchor.selector);
        let cache_key = compute_cache_key(workspace_root, &anchor.target);

        if let Some(ref key) = cache_key {
            let entry_opt = {
                let mut guard = self.cache.lock();
                guard.get(key).cloned()
            };
            if let Some(entry_lock) = entry_opt {
                if let Some(cached) = entry_lock.lock().get(&selector_key) {
                    return cached.clone();
                }
            }
        }

        let scratch = match &cache_key {
            Some(key) => self.scratch_for(key),
            None => Arc::default(),
        };
        let hints = self.run_pipeline(workspace_root, anchor, &scratch);

        if let Some(key) = cache_key {
            let entry_lock = {
                let mut guard = self.cache.lock();
                if let Some(existing) = guard.get(&key) {
                    existing.clone()
                } else {
                    let created = Arc::new(Mutex::new(HashMap::new()));
                    guard.put(key, created.clone());
                    created
                }
            };
            entry_lock.lock().insert(selector_key, hints.clone());
        }

        hints
    }

    fn scratch_for(&self, key: &ArtifactCacheKey) -> Arc<ArtifactScratch> {
        let mut slot = self.scratch.lock();
        match &*slot {
            Some((k, scratch)) if k == key => scratch.clone(),
            _ => {
                let scratch = Arc::new(ArtifactScratch::default());
                *slot = Some((key.clone(), scratch.clone()));
                scratch
            }
        }
    }

    fn run_pipeline(
        &self,
        workspace_root: &Path,
        anchor: &ArtifactAnchor,
        scratch: &ArtifactScratch,
    ) -> Vec<SourceHint> {
        let mut idx = 0;
        while idx < self.resolvers.len() {
            let tier_priority = self.resolvers[idx].priority();
            let mut tier_hints = Vec::new();

            while idx < self.resolvers.len() && self.resolvers[idx].priority() == tier_priority {
                if let Ok(found) = self.resolvers[idx].resolve_in(workspace_root, anchor, scratch) {
                    tier_hints.extend(found);
                }
                idx += 1;
            }

            if !tier_hints.is_empty() {
                tier_hints.sort_by(|a, b| {
                    a.confidence
                        .cmp(&b.confidence)
                        .then_with(|| a.path.cmp(&b.path))
                        .then_with(|| a.lines.start_line.cmp(&b.lines.start_line))
                });
                return tier_hints;
            }
        }

        Vec::new()
    }
}

fn compute_cache_key(workspace_root: &Path, target: &ArtifactTarget) -> Option<ArtifactCacheKey> {
    let canonical_root = canonicalize_workspace_root(workspace_root).ok()?;
    match target {
        ArtifactTarget::WorkspaceFile { path, sha256, .. } => {
            let abs = resolve_jailed_path(&canonical_root, path).ok()?;
            let artifact_sha = sha256
                .clone()
                .or_else(|| hash_workspace_file(&abs))?;

            // Incorporate stem-matched sidecar digest (if present) so editing `.synctex.gz`/`.typ`/`.md`
            // invalidates cached PDF resolutions automatically.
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

fn selector_cache_key(selector: &AnchorSelector) -> String {
    match selector {
        AnchorSelector::WholeArtifact => "whole".to_string(),
        AnchorSelector::TextRange { lines, quote, .. } => format!(
            "text:{}:{}:{}",
            lines.start_line, lines.end_line, quote.exact
        ),
        AnchorSelector::DiffRange {
            side,
            old_lines,
            new_lines,
            quote,
            ..
        } => format!(
            "diff:{side:?}:{old_lines:?}:{new_lines:?}:{}",
            quote.exact
        ),
        AnchorSelector::MarkdownBlock {
            heading_path,
            block_kind,
            block_ordinal,
            source_lines,
            quote,
        } => format!(
            "md:{heading_path:?}:{block_kind:?}:{block_ordinal}:{source_lines:?}:{}",
            quote.exact
        ),
        AnchorSelector::PdfText {
            segments,
            quote,
            outline_path,
        } => {
            let segs: Vec<String> = segments
                .iter()
                .map(|s| {
                    let rects: Vec<String> = s
                        .rects
                        .iter()
                        .map(|r| format!("{:.4},{:.4},{:.4},{:.4}", r.x, r.y, r.w, r.h))
                        .collect();
                    format!(
                        "p{}@{}x{}r{}[{}]",
                        s.page,
                        s.viewport.width,
                        s.viewport.height,
                        s.viewport.rotation_deg,
                        rects.join(";")
                    )
                })
                .collect();
            format!("pdf:{}:{outline_path:?}:{}", segs.join("|"), quote.exact)
        }
        AnchorSelector::SpatialRegion {
            page,
            geometry,
            viewport,
            nearby_text,
            outline_path,
            ..
        } => format!(
            "spatial:{page:?}:{geometry:?}:{}x{}r{}:{nearby_text:?}:{outline_path:?}",
            viewport.width, viewport.height, viewport.rotation_deg
        ),
    }
}
