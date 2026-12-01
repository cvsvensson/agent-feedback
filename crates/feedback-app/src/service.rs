use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use feedback_domain::{
    extract_text_quote, AnchorSelector, ArtifactContent, ArtifactTarget, BlobRef,
    CreateFeedbackRequest, DeleteFeedbackRequest, DiffBasis, DomainError, FeedbackDetail,
    FeedbackItem, FeedbackStatus, FeedbackSummary, GitDiffFileSummary, HostEvent,
    IncomingDecisionRequest, ListFeedbackQuery, ListFeedbackResponse, MediaType, Provenance,
    ReopenFeedbackRequest, ReplyFeedbackRequest, ResolveFeedbackRequest, SafeRelativePath,
    Sha256Hex, SourceHint, StatusCounts, ThreadId, ThreadOrigin, TrustRecord, WorkspaceFileEntry,
    DEFAULT_QUOTE_CONTEXT_CHARS,
};
use feedback_git::{CliGitProvider, GitAnchorReconciler};
use feedback_resolvers::ResolverPipeline;
use feedback_store::{
    default_data_dir, BlobStore, DiskFeedbackStore, FeedbackStore, StoreConfig, StoredThread,
    TrustStore, DEFAULT_LOCK_TIMEOUT, STORE_DIR_NAME,
};
use ignore::WalkBuilder;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::error::AppError;
use crate::paths::{
    classify_workspace_media_type, mime_type_for_path, path_to_posix, resolve_jailed_path,
    resolve_untrusted_workspace_path, url_encode,
};
use crate::pdf_sync::{PdfScanStamp, PdfSyncContext};
use crate::providers::{GitProvider, NoopGitProvider, NoopSourceResolver, SourceResolver};
use crate::reanchor::{AnchorReconciler, CachedArtifactFile};
use crate::watcher::{start_workspace_watcher_with_pdf_sync, RecentWriteTracker, WatcherHandle};

const DEFAULT_LIST_LIMIT: u32 = 200;
const DEFAULT_WATCH_DEBOUNCE: Duration = Duration::from_millis(60);
const EVENT_BUS_CAPACITY: usize = 256;

/// Configuration options for constructing [`FeedbackService`].
#[derive(Debug, Clone)]
pub struct ServiceConfig {
    pub workspace_root: PathBuf,
    pub lock_timeout: Duration,
    pub watch_debounce: Duration,
    /// Per-user directory holding the trust record; defaults to [`default_data_dir`].
    pub data_dir: Option<PathBuf>,
}

impl ServiceConfig {
    pub fn new(workspace_root: impl Into<PathBuf>) -> Self {
        Self {
            workspace_root: workspace_root.into(),
            lock_timeout: DEFAULT_LOCK_TIMEOUT,
            watch_debounce: DEFAULT_WATCH_DEBOUNCE,
            data_dir: default_data_dir(),
        }
    }

    pub fn with_data_dir(mut self, data_dir: impl Into<PathBuf>) -> Self {
        self.data_dir = Some(data_dir.into());
        self
    }
}

/// Summary returned by [`FeedbackService::init_workspace`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InitReport {
    pub store_dir: PathBuf,
    pub config: StoreConfig,
    pub git_exclude_updated: bool,
}

/// Workspace diagnostic summary returned by [`FeedbackService::doctor`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DoctorReport {
    pub workspace_root: PathBuf,
    pub store_initialized: bool,
    pub config_present: bool,
    pub gitignore_present: bool,
    pub gitattributes_present: bool,
    pub active_threads: usize,
    pub detached_threads: usize,
    pub blob_count: usize,
    pub corrupt_files: Vec<String>,
    pub stale_tmp_files: Vec<String>,
    pub warnings: Vec<String>,
}

/// Layer 2 application facade coordinating persistence, blobs, path jailing, file discovery,
/// Git diff / source-resolver providers, live drift resolution, and event broadcasting.
pub struct FeedbackService {
    canonical_workspace_root: PathBuf,
    store: Arc<dyn FeedbackStore>,
    blobs: Arc<dyn BlobStore>,
    reconciler: Arc<dyn AnchorReconciler>,
    git_provider: Arc<dyn GitProvider>,
    source_resolver: Arc<dyn SourceResolver>,
    trust: Arc<TrustStore>,
    hide_incoming: bool,
    watch_debounce: Duration,
    events_tx: broadcast::Sender<HostEvent>,
    recent_writes: Arc<Mutex<RecentWriteTracker>>,
    pdf_scan_cache: Arc<Mutex<HashMap<SafeRelativePath, PdfScanStamp>>>,
}

impl FeedbackService {
    /// Opens a [`FeedbackService`] for `workspace_root` with default settings and wired
    /// Git diff, live re-anchoring, and source-tracing providers.
    pub fn new(workspace_root: impl Into<PathBuf>) -> Result<Self, AppError> {
        Self::open(ServiceConfig::new(workspace_root))
    }

    pub fn open(config: ServiceConfig) -> Result<Self, AppError> {
        let canonical_workspace_root = fs::canonicalize(&config.workspace_root).map_err(|err| {
            AppError::Internal(format!(
                "failed to canonicalize workspace root `{}`: {err}",
                config.workspace_root.display()
            ))
        })?;

        let disk = Arc::new(DiskFeedbackStore::with_lock_timeout(
            &canonical_workspace_root,
            config.lock_timeout,
        ));
        let store: Arc<dyn FeedbackStore> = disk.clone();
        let blobs: Arc<dyn BlobStore> = disk;
        let trust = TrustStore::new(
            config.data_dir.as_deref(),
            &canonical_workspace_root,
            config.lock_timeout,
        );

        Ok(Self::with_components(
            canonical_workspace_root,
            store,
            blobs,
            Arc::new(GitAnchorReconciler::new()),
            config.watch_debounce,
        )
        .with_git_provider(Arc::new(CliGitProvider::new()))
        .with_source_resolver(Arc::new(ResolverPipeline::default_pipeline()))
        .with_trust_store(trust))
    }

    pub fn with_components(
        canonical_workspace_root: PathBuf,
        store: Arc<dyn FeedbackStore>,
        blobs: Arc<dyn BlobStore>,
        reconciler: Arc<dyn AnchorReconciler>,
        watch_debounce: Duration,
    ) -> Self {
        let (events_tx, _) = broadcast::channel(EVENT_BUS_CAPACITY);
        let trust = Arc::new(TrustStore::new(
            None,
            &canonical_workspace_root,
            DEFAULT_LOCK_TIMEOUT,
        ));
        Self {
            canonical_workspace_root,
            store,
            blobs,
            reconciler,
            git_provider: Arc::new(NoopGitProvider),
            source_resolver: Arc::new(NoopSourceResolver),
            trust,
            hide_incoming: false,
            watch_debounce,
            events_tx,
            recent_writes: Arc::new(Mutex::new(RecentWriteTracker::default())),
            pdf_scan_cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn with_reconciler(mut self, reconciler: Arc<dyn AnchorReconciler>) -> Self {
        self.reconciler = reconciler;
        self
    }

    pub fn with_git_provider(mut self, git_provider: Arc<dyn GitProvider>) -> Self {
        self.git_provider = git_provider;
        self
    }

    pub fn with_source_resolver(mut self, source_resolver: Arc<dyn SourceResolver>) -> Self {
        self.source_resolver = source_resolver;
        self
    }

    pub fn with_blob_store(mut self, blobs: Arc<dyn BlobStore>) -> Self {
        self.blobs = blobs;
        self
    }

    pub fn with_trust_store(mut self, trust: TrustStore) -> Self {
        self.trust = Arc::new(trust);
        self
    }

    /// Restricts this service to what agents may see: Incoming threads are invisible and cannot
    /// be read, changed, adopted or dismissed.
    pub fn for_agents(mut self) -> Self {
        self.hide_incoming = true;
        self
    }

    pub fn hides_incoming(&self) -> bool {
        self.hide_incoming
    }

    pub fn set_reconciler(&mut self, reconciler: Arc<dyn AnchorReconciler>) {
        self.reconciler = reconciler;
    }

    pub fn set_git_provider(&mut self, git_provider: Arc<dyn GitProvider>) {
        self.git_provider = git_provider;
    }

    pub fn set_source_resolver(&mut self, source_resolver: Arc<dyn SourceResolver>) {
        self.source_resolver = source_resolver;
    }

    pub fn workspace_root(&self) -> &Path {
        &self.canonical_workspace_root
    }

    pub fn workspace_name(&self) -> String {
        self.canonical_workspace_root
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("workspace")
            .to_string()
    }

    pub fn store(&self) -> &Arc<dyn FeedbackStore> {
        &self.store
    }

    pub fn supports_git_diff(&self) -> bool {
        self.git_provider.is_enabled()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<HostEvent> {
        self.events_tx.subscribe()
    }

    pub fn start_watcher(&self) -> Result<WatcherHandle, AppError> {
        start_workspace_watcher_with_pdf_sync(
            self.canonical_workspace_root.clone(),
            Arc::clone(&self.store),
            Arc::clone(&self.recent_writes),
            self.events_tx.clone(),
            self.watch_debounce,
            Some(self.pdf_sync_context()),
        )
    }

    /// Resolves a validated [`SafeRelativePath`] inside `workspace_root`, rejecting symlink escapes.
    pub fn resolve_jailed_path(&self, rel: &SafeRelativePath) -> Result<PathBuf, AppError> {
        resolve_jailed_path(&self.canonical_workspace_root, rel)
    }

    /// Parses and jails an untrusted path string, rejecting traversal or symlink escapes with `PathEscape`.
    pub fn resolve_untrusted_path(
        &self,
        raw: &str,
    ) -> Result<(SafeRelativePath, PathBuf), AppError> {
        resolve_untrusted_workspace_path(&self.canonical_workspace_root, raw)
    }

    /// Discovers reviewable workspace artifacts respecting `.gitignore` and excluding `.git`,
    /// `node_modules`, `target`, and `.agent-feedback`.
    pub fn list_workspace_files(
        &self,
        prefix: Option<&str>,
    ) -> Result<Vec<WorkspaceFileEntry>, AppError> {
        let normalized_prefix = prefix.map(|p| p.trim().trim_start_matches("./"));

        let mut counts_by_path: HashMap<String, (u32, u32, u32)> = HashMap::new();
        for stored in self.counted_threads()? {
            if let Some(target_path) = stored.item.anchor.target.path() {
                let entry = counts_by_path
                    .entry(target_path.as_str().to_string())
                    .or_default();
                match stored.item.status {
                    FeedbackStatus::Open => entry.0 += 1,
                    FeedbackStatus::Resolved => entry.1 += 1,
                }
                entry.2 += 1;
            }
        }

        let mut builder = WalkBuilder::new(&self.canonical_workspace_root);
        builder
            .hidden(false)
            .git_ignore(true)
            .git_global(true)
            .git_exclude(true)
            .ignore(true)
            .require_git(false)
            .follow_links(false)
            .filter_entry(|entry| {
                let name = entry.file_name().to_string_lossy();
                !matches!(
                    name.as_ref(),
                    ".git" | "node_modules" | "target" | STORE_DIR_NAME
                )
            });

        let mut entries = Vec::new();
        for dent_res in builder.build() {
            let dent = match dent_res {
                Ok(d) => d,
                Err(_) => continue,
            };
            if !dent.file_type().is_some_and(|ft| ft.is_file()) {
                continue;
            }

            let abs_path = dent.path();
            let Ok(rel_os) = abs_path.strip_prefix(&self.canonical_workspace_root) else {
                continue;
            };
            let Some(rel_posix) = path_to_posix(rel_os) else {
                continue;
            };
            let Ok(safe_rel) = SafeRelativePath::new(rel_posix) else {
                continue;
            };

            if let Some(pref) = normalized_prefix {
                if !pref.is_empty() && !safe_rel.as_str().starts_with(pref) {
                    continue;
                }
            }

            // Verify canonical path remains jailed inside workspace_root.
            let Ok(canon) = fs::canonicalize(abs_path) else {
                continue;
            };
            if !canon.starts_with(&self.canonical_workspace_root) {
                continue;
            }

            let Some(media_type) = classify_workspace_media_type(&safe_rel, &canon)? else {
                continue;
            };
            let meta = fs::metadata(&canon).map_err(|err| {
                AppError::Internal(format!("failed to stat `{}`: {err}", safe_rel))
            })?;

            let (open_count, resolved_count, total_count) = counts_by_path
                .get(safe_rel.as_str())
                .copied()
                .unwrap_or((0, 0, 0));

            entries.push(WorkspaceFileEntry {
                path: safe_rel,
                media_type,
                size_bytes: meta.len(),
                open_count,
                resolved_count,
                total_count,
            });
        }

        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(entries)
    }

    /// Lists local Git diffs via the installed [`GitProvider`], annotated with thread counts.
    pub fn list_diffs(
        &self,
        basis: Option<&DiffBasis>,
    ) -> Result<Vec<GitDiffFileSummary>, AppError> {
        let mut diffs = self
            .git_provider
            .list_diffs(&self.canonical_workspace_root, basis)?;
        if diffs.is_empty() {
            return Ok(diffs);
        }

        let mut counts: HashMap<(String, DiffBasis), (u32, u32, u32)> = HashMap::new();
        for stored in self.counted_threads()? {
            if let ArtifactTarget::GitDiffEntry {
                new_path, basis, ..
            } = &stored.item.anchor.target
            {
                let entry = counts
                    .entry((new_path.as_str().to_string(), basis.clone()))
                    .or_default();
                match stored.item.status {
                    FeedbackStatus::Open => entry.0 += 1,
                    FeedbackStatus::Resolved => entry.1 += 1,
                }
                entry.2 += 1;
            }
        }

        for diff in &mut diffs {
            if let Some((open, resolved, total)) = counts
                .get(&(diff.new_path.as_str().to_string(), diff.basis.clone()))
                .copied()
            {
                diff.open_count = open;
                diff.resolved_count = resolved;
                diff.total_count = total;
            }
        }

        Ok(diffs)
    }

    /// Reads an artifact payload (`ArtifactContent::Text`, `Binary`, or `Diff`).
    pub fn read_artifact(&self, target: &ArtifactTarget) -> Result<ArtifactContent, AppError> {
        match target {
            ArtifactTarget::WorkspaceFile {
                path, media_type, ..
            } => {
                let abs_path = self.resolve_jailed_path(path)?;
                let bytes = read_workspace_bytes(&abs_path, path.as_str())?;
                let sha256 = Sha256Hex::hash_bytes(&bytes);
                let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
                let git_head_oid = self
                    .git_provider
                    .head_oid(&self.canonical_workspace_root);

                match media_type {
                    MediaType::Text | MediaType::Markdown => {
                        let content = String::from_utf8(bytes).map_err(|_| {
                            DomainError::validation_field(
                                "path",
                                format!("file `{path}` is not valid UTF-8 text"),
                            )
                        })?;
                        Ok(ArtifactContent::Text {
                            path: path.clone(),
                            media_type: *media_type,
                            sha256,
                            size_bytes,
                            content,
                            git_head_oid,
                        })
                    }
                    MediaType::Pdf | MediaType::RasterImage | MediaType::Svg => {
                        let mime_type = mime_type_for_path(path, Some(*media_type)).to_string();
                        let raw_url = format!("/api/raw?path={}", url_encode(path.as_str()));
                        Ok(ArtifactContent::Binary {
                            target: ArtifactTarget::WorkspaceFile {
                                path: path.clone(),
                                media_type: *media_type,
                                sha256: Some(sha256.clone()),
                                git_head_oid,
                            },
                            media_type: *media_type,
                            sha256,
                            size_bytes,
                            mime_type,
                            raw_url,
                        })
                    }
                }
            }
            ArtifactTarget::GitDiffEntry { .. } => self
                .git_provider
                .read_diff(&self.canonical_workspace_root, target),
            ArtifactTarget::ExternalArtifact { .. } => Err(AppError::Unsupported(
                "ExternalArtifact raw content cannot be read from workspace disk".to_string(),
            )),
        }
    }

    /// Convenience helper for HTTP `GET /api/artifact?path=...` that enforces path jailing,
    /// detects the workspace file's `MediaType`, and returns [`ArtifactContent`].
    pub fn read_workspace_artifact_by_path(&self, raw_path: &str) -> Result<ArtifactContent, AppError> {
        let (safe_rel, abs_path) = self.resolve_untrusted_path(raw_path)?;
        if !abs_path.is_file() {
            return Err(AppError::not_found("workspace file", safe_rel.as_str()));
        }
        let media_type = classify_workspace_media_type(&safe_rel, &abs_path)?.ok_or_else(|| {
            DomainError::validation_field(
                "path",
                format!("unsupported binary workspace artifact `{safe_rel}`"),
            )
        })?;
        self.read_artifact(&ArtifactTarget::WorkspaceFile {
            path: safe_rel,
            media_type,
            sha256: None,
            git_head_oid: None,
        })
    }

    /// Reads raw bytes and MIME content-type for a jailed [`SafeRelativePath`].
    pub fn read_raw_workspace_file(
        &self,
        path: &SafeRelativePath,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let abs_path = self.resolve_jailed_path(path)?;
        let bytes = read_workspace_bytes(&abs_path, path.as_str())?;
        let media_type = classify_workspace_media_type(path, &abs_path).ok().flatten();
        let mime = mime_type_for_path(path, media_type);
        Ok((bytes, mime))
    }

    /// Reads raw bytes and MIME content-type from an untrusted query path string.
    pub fn read_raw_workspace_file_untrusted(
        &self,
        raw_path: &str,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let (safe_rel, _) = self.resolve_untrusted_path(raw_path)?;
        self.read_raw_workspace_file(&safe_rel)
    }

    /// Validates and stores a content-addressed PNG blob (`.agent-feedback/blobs/<sha256>.png`).
    pub fn upload_blob(&self, png_bytes: &[u8]) -> Result<BlobRef, AppError> {
        self.blobs.write_png_blob(png_bytes).map_err(AppError::from)
    }

    /// Reads raw PNG bytes for a stored content-addressed blob.
    pub fn get_blob(&self, sha256: &Sha256Hex) -> Result<Vec<u8>, AppError> {
        self.blobs.get_blob(sha256).map_err(AppError::from)
    }

    /// Prunes unreferenced PNG blobs from `.agent-feedback/blobs/`.
    pub fn gc_blobs(&self) -> Result<u32, AppError> {
        self.blobs
            .gc_unreferenced_blobs()
            .map_err(AppError::from)
    }

    /// Creates a new `open` feedback thread, auto-populating `WorkspaceFile.sha256`,
    /// empty `TextQuote`s, and `SourceHint`s before domain validation.
    pub fn create_feedback(&self, mut req: CreateFeedbackRequest) -> Result<FeedbackDetail, AppError> {
        if let ArtifactTarget::WorkspaceFile {
            path,
            media_type,
            sha256,
            git_head_oid,
        } = &mut req.anchor.target
        {
            let abs_path = self.resolve_jailed_path(path)?;
            let bytes = read_workspace_bytes(&abs_path, path.as_str())?;
            if sha256.is_none() {
                *sha256 = Some(Sha256Hex::hash_bytes(&bytes));
            }
            if git_head_oid.is_none() {
                *git_head_oid = self
                    .git_provider
                    .head_oid(&self.canonical_workspace_root);
            }

            let needs_quote = match &req.anchor.selector {
                AnchorSelector::TextRange { quote, .. } => quote.exact.is_empty(),
                AnchorSelector::MarkdownBlock {
                    source_lines: Some(_),
                    quote,
                    ..
                } => quote.exact.is_empty(),
                _ => false,
            };

            if needs_quote && media_type.is_textual() {
                let text = String::from_utf8(bytes).map_err(|_| {
                    DomainError::validation_field(
                        "path",
                        format!("file `{path}` is not valid UTF-8 text"),
                    )
                })?;
                match &mut req.anchor.selector {
                    AnchorSelector::TextRange { lines, quote, .. } => {
                        *quote = extract_text_quote(&text, lines, DEFAULT_QUOTE_CONTEXT_CHARS)?;
                    }
                    AnchorSelector::MarkdownBlock {
                        source_lines: Some(lines),
                        quote,
                        ..
                    } => {
                        *quote = extract_text_quote(&text, lines, DEFAULT_QUOTE_CONTEXT_CHARS)?;
                    }
                    _ => {}
                }
            }
        }

        req.anchor.validate()?;
        for blob in [req.anchor.selector.snapshot(), req.anchor.selector.context_snapshot()]
            .into_iter()
            .flatten()
        {
            if self.blobs.get_blob(&blob.sha256).is_err() {
                return Err(DomainError::validation_field(
                    "selector",
                    format!("snapshot blob `{}` is missing; upload it first", blob.sha256),
                )
                .into());
            }
        }

        let resolved_hints = self
            .source_resolver
            .resolve_hints(&self.canonical_workspace_root, &req.anchor);
        req.source_hints = merge_source_hints(req.source_hints, resolved_hints);

        let item = FeedbackItem::create(
            req.anchor,
            req.body,
            req.author,
            req.source_hints,
            Utc::now(),
        )?;

        let saved = self.store.create(item)?;
        let (id, etag) = (saved.item.id, saved.etag.clone());
        self.record_trust(|record| record.vouch(id, ThreadOrigin::Local, etag));
        self.record_and_broadcast(saved.item.id, Some(saved.etag.clone()), "created");
        Ok(self.build_detail(saved.item, saved.etag))
    }

    /// Queries persisted feedback threads, returning status counts (scoped by `query.path`
    /// before status filtering), sorted by `(updated_at DESC, id ASC)`.
    pub fn list_feedback(&self, query: &ListFeedbackQuery) -> Result<ListFeedbackResponse, AppError> {
        self.pdf_sync_context()
            .sync_workspace_pdfs(query.path.as_deref(), true)?;

        let all = self.visible_threads()?;

        let path_scoped: Vec<_> = match query.path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            Some(path_filter) => all
                .into_iter()
                .filter(|(stored, _)| thread_matches_path(&stored.item, path_filter))
                .collect(),
            None => all,
        };

        let mut counts = StatusCounts::default();
        for (stored, provenance) in &path_scoped {
            if provenance.incoming {
                counts.incoming += 1;
            } else {
                counts.increment(&stored.item);
            }
        }
        let list_incoming = query.include_incoming && !self.hide_incoming;

        let search_needle = query
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase);

        let mut matched: Vec<_> = path_scoped
            .into_iter()
            .filter(|(stored, provenance)| {
                if provenance.incoming && !list_incoming {
                    return false;
                }
                let item = &stored.item;
                if let Some(statuses) = &query.status {
                    if !statuses.is_empty() && !statuses.contains(&item.status) {
                        return false;
                    }
                }
                if let Some(kind) = query.kind {
                    if item.anchor.selector.kind() != kind {
                        return false;
                    }
                }
                if let Some(needle) = &search_needle {
                    if !thread_matches_search(item, needle) {
                        return false;
                    }
                }
                true
            })
            .collect();

        matched.sort_by(|(a, _), (b, _)| {
            b.item
                .updated_at
                .cmp(&a.item.updated_at)
                .then_with(|| a.item.id.cmp(&b.item.id))
        });

        let total_matched = u32::try_from(matched.len()).unwrap_or(u32::MAX);
        let offset = query.offset.unwrap_or(0) as usize;
        let limit = query.limit.unwrap_or(DEFAULT_LIST_LIMIT) as usize;

        let mut file_cache: HashMap<String, Option<CachedArtifactFile>> = HashMap::new();
        let items = matched
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|(stored, provenance)| {
                let resolution = self.reconciler.resolve(
                    &self.canonical_workspace_root,
                    &stored.item,
                    &mut file_cache,
                );
                FeedbackSummary::from_item(
                    &stored.item,
                    stored.etag,
                    resolution.as_ref(),
                    &provenance,
                )
            })
            .collect();

        Ok(ListFeedbackResponse {
            counts,
            items,
            total_matched,
        })
    }

    pub fn get_feedback(&self, id_or_prefix: &str) -> Result<FeedbackDetail, AppError> {
        let stored = self.get_visible(id_or_prefix)?;
        Ok(self.build_detail(stored.item, stored.etag))
    }

    pub fn reply_feedback(
        &self,
        id_or_prefix: &str,
        req: ReplyFeedbackRequest,
    ) -> Result<FeedbackDetail, AppError> {
        let id = self.get_visible(id_or_prefix)?.item.id;
        let expected_etag = req.expected_etag.clone();

        let saved = self.mutate_and_map(id, expected_etag.as_ref(), |item| {
            let now = Utc::now().max(item.updated_at);
            item.reply(req.body.clone(), req.author, now)?;
            Ok(())
        })?;

        self.record_and_broadcast(id, Some(saved.etag.clone()), "replied");
        Ok(self.build_detail(saved.item, saved.etag))
    }

    pub fn resolve_feedback(
        &self,
        id_or_prefix: &str,
        req: ResolveFeedbackRequest,
    ) -> Result<FeedbackDetail, AppError> {
        let id = self.get_visible(id_or_prefix)?.item.id;
        let expected_etag = req.expected_etag.clone();

        let saved = self.mutate_and_map(id, expected_etag.as_ref(), |item| {
            let now = Utc::now().max(item.updated_at);
            item.resolve(req.reply.clone(), req.author, now)?;
            Ok(())
        })?;

        self.record_and_broadcast(id, Some(saved.etag.clone()), "resolved");
        Ok(self.build_detail(saved.item, saved.etag))
    }

    pub fn reopen_feedback(
        &self,
        id_or_prefix: &str,
        req: ReopenFeedbackRequest,
    ) -> Result<FeedbackDetail, AppError> {
        let id = self.get_visible(id_or_prefix)?.item.id;
        let expected_etag = req.expected_etag.clone();

        let saved = self.mutate_and_map(id, expected_etag.as_ref(), |item| {
            let now = Utc::now().max(item.updated_at);
            item.reopen(req.reply.clone(), req.author, now)?;
            Ok(())
        })?;

        self.record_and_broadcast(id, Some(saved.etag.clone()), "reopened");
        Ok(self.build_detail(saved.item, saved.etag))
    }

    pub fn delete_feedback(
        &self,
        id_or_prefix: &str,
        req: DeleteFeedbackRequest,
    ) -> Result<(), AppError> {
        let id = self.get_visible(id_or_prefix)?.item.id;
        self.store
            .delete(id, req.expected_etag.as_ref())
            .map_err(|err| AppError::from_store(err, |item, etag| self.build_detail(item, etag)))?;
        self.record_trust(|record| record.dismiss(id));

        self.recent_writes.lock().record_delete(id);
        let _ = self.events_tx.send(HostEvent::StoreUpdated {
            thread_id: Some(id),
            etag: None,
            action: Some("deleted".to_string()),
        });
        Ok(())
    }

    /// Use: accepts each thread as it is now (or as of `expected_etag`), so it stops being
    /// Incoming and keeps its origin. A user action, refused for agents.
    pub fn adopt_feedback(
        &self,
        req: &IncomingDecisionRequest,
    ) -> Result<Vec<FeedbackDetail>, AppError> {
        self.ensure_user_scope("adopt")?;
        let mut adopted = Vec::with_capacity(req.threads.len());
        for thread in &req.threads {
            let stored = self.get_visible(&thread.id)?;
            if thread
                .expected_etag
                .as_ref()
                .is_some_and(|expected| expected != &stored.etag)
            {
                return Err(AppError::EtagConflict {
                    detail: Box::new(self.build_detail(stored.item, stored.etag)),
                });
            }
            let (id, etag) = (stored.item.id, stored.etag.clone());
            self.trust.update(|record| record.adopt(id, etag))?;
            self.record_and_broadcast(id, Some(stored.etag.clone()), "adopted");
            adopted.push(self.build_detail(stored.item, stored.etag));
        }
        Ok(adopted)
    }

    /// Dismiss: deletes each thread and keeps it from coming back on later scans. A user action,
    /// refused for agents.
    pub fn dismiss_feedback(&self, req: &IncomingDecisionRequest) -> Result<u32, AppError> {
        self.ensure_user_scope("dismiss")?;
        for thread in &req.threads {
            self.delete_feedback(
                &thread.id,
                DeleteFeedbackRequest {
                    expected_etag: thread.expected_etag.clone(),
                },
            )?;
        }
        Ok(u32::try_from(req.threads.len()).unwrap_or(u32::MAX))
    }

    pub fn refresh_feedback(
        &self,
        id_or_prefix: Option<&str>,
        path: Option<&str>,
    ) -> Result<(), AppError> {
        let synced_count = if id_or_prefix.is_none() {
            self.pdf_sync_context().sync_workspace_pdfs(path, false)?
        } else {
            0
        };

        let path_filter = path
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(|raw| {
                SafeRelativePath::from_lossy_platform_path(raw)
                    .map(|p| p.into_string())
                    .unwrap_or_else(|_| raw.to_string())
            });

        let targets = match id_or_prefix {
            Some(prefix) => vec![self.get_visible(prefix)?],
            None => self
                .store
                .list()?
                .into_iter()
                .filter(|stored| {
                    path_filter
                        .as_deref()
                        .is_none_or(|filter| thread_matches_path(&stored.item, filter))
                })
                .collect(),
        };

        let requested_thread_id = if id_or_prefix.is_some() {
            targets.first().map(|s| s.item.id)
        } else {
            None
        };

        let mut any_updated = false;
        for stored in targets {
            let resolved = self
                .source_resolver
                .resolve_hints(&self.canonical_workspace_root, &stored.item.anchor);
            if let Some(updated_hints) =
                reconcile_refreshed_source_hints(&stored.item.source_hints, resolved)
            {
                let id = stored.item.id;
                let saved = match self.mutate_and_map(id, Some(&stored.etag), |item| {
                    item.source_hints = updated_hints.clone();
                    item.updated_at = Utc::now().max(item.updated_at);
                    Ok(())
                }) {
                    Ok(saved) => saved,
                    // Changed concurrently; the next refresh picks it up.
                    Err(AppError::EtagConflict { .. }) => continue,
                    Err(err) => return Err(err),
                };
                any_updated = true;
                self.record_and_broadcast(id, Some(saved.etag), "refreshed");
            }
        }

        if !any_updated && synced_count == 0 {
            let _ = self.events_tx.send(HostEvent::StoreUpdated {
                thread_id: requested_thread_id,
                etag: None,
                action: Some("refreshed".to_string()),
            });
        }

        Ok(())
    }

    pub fn init_workspace(&self, private: bool) -> Result<InitReport, AppError> {
        let config = self.store.ensure_initialized()?;
        let mut git_exclude_updated = false;

        if private {
            let git_info_dir = self.canonical_workspace_root.join(".git").join("info");
            if git_info_dir.is_dir() {
                let exclude_path = git_info_dir.join("exclude");
                let existing = match fs::read_to_string(&exclude_path) {
                    Ok(content) => content,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
                    Err(err) => {
                        return Err(AppError::Internal(format!(
                            "failed to read `{}`: {err}",
                            exclude_path.display()
                        )));
                    }
                };

                let already_excluded = existing.lines().any(|line| {
                    let t = line.trim();
                    t == ".agent-feedback/" || t == ".agent-feedback"
                });

                if !already_excluded {
                    let mut file = OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&exclude_path)
                        .map_err(|err| {
                            AppError::Internal(format!(
                                "failed to open `{}`: {err}",
                                exclude_path.display()
                            ))
                        })?;

                    if !existing.is_empty() && !existing.ends_with('\n') {
                        writeln!(file).map_err(|err| {
                            AppError::Internal(format!("failed to write exclude entry: {err}"))
                        })?;
                    }
                    writeln!(file, ".agent-feedback/").map_err(|err| {
                        AppError::Internal(format!("failed to write exclude entry: {err}"))
                    })?;
                    git_exclude_updated = true;
                }
            }
        }

        Ok(InitReport {
            store_dir: self.store.layout().root().to_path_buf(),
            config,
            git_exclude_updated,
        })
    }

    pub fn doctor(&self) -> Result<DoctorReport, AppError> {
        let layout = self.store.layout();
        let store_initialized = layout.is_initialized();
        let config_present = layout.config_path().is_file();
        let gitignore_present = layout.gitignore_path().is_file();
        let gitattributes_present = layout.gitattributes_path().is_file();

        let mut warnings = Vec::new();

        let threads = self.store.list().unwrap_or_else(|err| {
            warnings.push(err.to_string());
            Vec::new()
        });
        let active_threads = threads.len();
        let mut file_cache = HashMap::new();
        let detached_threads = threads
            .iter()
            .filter_map(|stored| {
                self.reconciler
                    .resolve(&self.canonical_workspace_root, &stored.item, &mut file_cache)
            })
            .filter(|res| matches!(res.status, feedback_domain::AnchorDriftStatus::Detached))
            .count();
        let corrupt_files: Vec<String> = self
            .store
            .corrupt_thread_files()
            .unwrap_or_default()
            .into_iter()
            .map(|(path, _)| {
                path.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default()
            })
            .collect();
        let stale_tmp_files: Vec<String> = fs::read_dir(layout.threads_dir())
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| name.contains(".tmp"))
            .collect();

        let blob_count = fs::read_dir(layout.blobs_dir())
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.ends_with(".png") && !name.starts_with('.'))
            })
            .count();

        if store_initialized && (!gitignore_present || !gitattributes_present) {
            warnings.push(
                "store metadata files (.gitignore/.gitattributes) are incomplete".to_string(),
            );
        }
        if !corrupt_files.is_empty() {
            warnings.push(format!(
                "{} corrupt thread file(s) detected",
                corrupt_files.len()
            ));
        }
        if !self.trust.is_available() {
            warnings.push(
                "no per-user data directory outside the workspace: every thread is Incoming and cannot be adopted"
                    .to_string(),
            );
        }
        if !stale_tmp_files.is_empty() {
            warnings.push(format!(
                "{} stale temp file(s) found in threads/",
                stale_tmp_files.len()
            ));
        }

        Ok(DoctorReport {
            workspace_root: self.canonical_workspace_root.clone(),
            store_initialized,
            config_present,
            gitignore_present,
            gitattributes_present,
            active_threads,
            detached_threads,
            blob_count,
            corrupt_files,
            stale_tmp_files,
            warnings,
        })
    }

    /// Changes a thread under its lock. The trust record follows the write, so a thread trusted
    /// before stays trusted and an Incoming one stays Incoming.
    fn mutate_and_map(
        &self,
        id: ThreadId,
        expected_etag: Option<&Sha256Hex>,
        mut mutate: impl FnMut(&mut FeedbackItem) -> Result<(), feedback_store::StoreError>,
    ) -> Result<StoredThread, AppError> {
        self.store
            .mutate_thread(id, expected_etag, &mut |item| {
                let before = item.compute_etag()?;
                if self.hide_incoming && self.trust.load().provenance(id, &before).incoming {
                    return Err(thread_not_found(id).into());
                }
                mutate(item)?;
                item.validate()?;
                let after = item.compute_etag()?;
                self.record_trust(|record| record.advance(id, &before, after));
                Ok(())
            })
            .map_err(|err| AppError::from_store(err, |item, etag| self.build_detail(item, etag)))
    }

    fn build_detail(&self, item: FeedbackItem, etag: Sha256Hex) -> FeedbackDetail {
        let mut cache = HashMap::new();
        let resolution = self
            .reconciler
            .resolve(&self.canonical_workspace_root, &item, &mut cache);
        let Provenance { origin, incoming } = self.trust.load().provenance(item.id, &etag);
        FeedbackDetail {
            item,
            etag,
            resolution,
            origin,
            incoming,
        }
    }

    /// Threads not dismissed, with their provenance.
    fn visible_threads(&self) -> Result<Vec<(StoredThread, Provenance)>, AppError> {
        let record = self.trust.load();
        Ok(self
            .store
            .list()?
            .into_iter()
            .filter(|stored| !record.is_dismissed(stored.item.id))
            .map(|stored| {
                let provenance = record.provenance(stored.item.id, &stored.etag);
                (stored, provenance)
            })
            .collect())
    }

    /// Threads that count towards per-file open/resolved numbers: not Incoming, not dismissed.
    fn counted_threads(&self) -> Result<Vec<StoredThread>, AppError> {
        Ok(self
            .visible_threads()?
            .into_iter()
            .filter(|(_, provenance)| !provenance.incoming)
            .map(|(stored, _)| stored)
            .collect())
    }

    /// Loads a thread that this caller may see: dismissed threads are gone for everyone and
    /// Incoming threads do not exist for agents.
    fn get_visible(&self, id_or_prefix: &str) -> Result<StoredThread, AppError> {
        let stored = self.store.get_by_ref(id_or_prefix)?;
        let record = self.trust.load();
        let id = stored.item.id;
        if record.is_dismissed(id)
            || (self.hide_incoming && record.provenance(id, &stored.etag).incoming)
        {
            return Err(thread_not_found(id).into());
        }
        Ok(stored)
    }

    fn ensure_user_scope(&self, action: &str) -> Result<(), AppError> {
        if self.hide_incoming {
            return Err(AppError::Unsupported(format!(
                "only the user can {action} incoming threads"
            )));
        }
        Ok(())
    }

    /// Updates the trust record; a record that cannot be written leaves the affected threads
    /// Incoming, which is the safe outcome.
    fn record_trust(&self, change: impl FnOnce(&mut TrustRecord)) {
        record_trust(&self.trust, change);
    }

    fn record_and_broadcast(&self, thread_id: ThreadId, etag: Option<Sha256Hex>, action: &str) {
        if let Some(ref etag_val) = etag {
            self.recent_writes.lock().record(thread_id, etag_val.clone());
        }
        let _ = self.events_tx.send(HostEvent::StoreUpdated {
            thread_id: Some(thread_id),
            etag,
            action: Some(action.to_string()),
        });
    }

    fn pdf_sync_context(&self) -> PdfSyncContext {
        PdfSyncContext {
            canonical_workspace_root: self.canonical_workspace_root.clone(),
            store: Arc::clone(&self.store),
            source_resolver: Arc::clone(&self.source_resolver),
            git_provider: Arc::clone(&self.git_provider),
            trust: Arc::clone(&self.trust),
            recent_writes: Arc::clone(&self.recent_writes),
            events_tx: self.events_tx.clone(),
            pdf_scan_cache: Arc::clone(&self.pdf_scan_cache),
        }
    }
}

pub(crate) fn record_trust(trust: &TrustStore, change: impl FnOnce(&mut TrustRecord)) {
    if !trust.is_available() {
        return;
    }
    if let Err(err) = trust.update(change) {
        tracing::warn!("failed to update the trust record: {err}");
    }
}

fn thread_not_found(id: ThreadId) -> DomainError {
    DomainError::NotFound {
        entity: "thread".to_string(),
        id: id.to_string(),
    }
}

fn merge_source_hints(caller: Vec<SourceHint>, resolved: Vec<SourceHint>) -> Vec<SourceHint> {
    let best_caller_conf = caller.iter().map(|h| h.confidence).min();
    let filtered_resolved = resolved.into_iter().filter(|hint| {
        best_caller_conf.is_none_or(|caller_conf| hint.confidence <= caller_conf)
    });

    let mut merged: Vec<SourceHint> = Vec::with_capacity(caller.len());
    for hint in caller.into_iter().chain(filtered_resolved) {
        if let Some(existing) = merged
            .iter_mut()
            .find(|h| h.path == hint.path && h.lines == hint.lines)
        {
            if hint.confidence < existing.confidence
                || (hint.confidence == existing.confidence
                    && existing.note.is_none()
                    && hint.note.is_some())
            {
                *existing = hint;
            }
        } else {
            merged.push(hint);
        }
    }

    merged.sort_by(|a, b| {
        a.confidence
            .cmp(&b.confidence)
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.lines.start_line.cmp(&b.lines.start_line))
            .then_with(|| a.lines.end_line.cmp(&b.lines.end_line))
    });
    merged
}

fn reconcile_refreshed_source_hints(
    existing: &[SourceHint],
    resolved: Vec<SourceHint>,
) -> Option<Vec<SourceHint>> {
    if resolved.is_empty() {
        return None;
    }
    let normalized = merge_source_hints(Vec::new(), resolved);
    if normalized.is_empty() {
        return None;
    }
    if existing.is_empty() {
        return Some(normalized);
    }

    let existing_best = existing.iter().map(|h| h.confidence).min()?;
    let resolved_best = normalized.iter().map(|h| h.confidence).min()?;

    if resolved_best < existing_best {
        return Some(normalized);
    }
    if resolved_best == existing_best {
        let same_resolver = normalized
            .iter()
            .any(|r| existing.iter().any(|e| e.resolver == r.resolver));
        if same_resolver && normalized.as_slice() != existing {
            return Some(normalized);
        }
    }

    None
}

fn read_workspace_bytes(abs_path: &Path, display_path: &str) -> Result<Vec<u8>, AppError> {
    match fs::read(abs_path) {
        Ok(bytes) => Ok(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Err(AppError::not_found("workspace file", display_path))
        }
        Err(err) => Err(AppError::Internal(format!(
            "failed to read `{display_path}`: {err}"
        ))),
    }
}

fn thread_matches_path(item: &FeedbackItem, candidate: &str) -> bool {
    let target_match = item
        .anchor
        .target
        .path()
        .is_some_and(|p| p.as_str() == candidate)
        || item.anchor.target.matches_path(candidate);

    target_match
        || item
            .source_hints
            .iter()
            .any(|hint| hint.path.as_str() == candidate)
}

fn thread_matches_search(item: &FeedbackItem, needle_lower: &str) -> bool {
    if item
        .anchor
        .target
        .summary_label()
        .to_lowercase()
        .contains(needle_lower)
    {
        return true;
    }

    if let Some(quote) = item.anchor.selector.quote() {
        if quote.exact.to_lowercase().contains(needle_lower)
            || quote.prefix.to_lowercase().contains(needle_lower)
            || quote.suffix.to_lowercase().contains(needle_lower)
        {
            return true;
        }
    }

    if let AnchorSelector::SpatialRegion {
        nearby_text: Some(text),
        ..
    } = &item.anchor.selector
    {
        if text.to_lowercase().contains(needle_lower) {
            return true;
        }
    }

    item.comments
        .iter()
        .any(|msg| msg.body.to_lowercase().contains(needle_lower))
}
