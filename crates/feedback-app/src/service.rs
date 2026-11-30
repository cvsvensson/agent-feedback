use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use feedback_domain::{
    extract_text_quote, AnchorSelector, ArtifactContent, ArtifactTarget, BulkResolveRequest,
    BulkResolveResponse, CreateFeedbackInput, CreateFeedbackRequest, DeleteFeedbackRequest,
    DomainError, FeedbackCommand, FeedbackDetail, FeedbackItem, FeedbackStatus, FeedbackSummary,
    HostEvent, ListFeedbackQuery, ListFeedbackResponse, MediaType, MessageKind,
    ReopenFeedbackRequest, ReplyFeedbackRequest, ResolutionDisposition, ResolveFeedbackRequest,
    SafeRelativePath, Sha256Hex, StateMachineConfig, StatusCounts, ThreadId, WorkspaceFileEntry,
    AddressFeedbackRequest, DEFAULT_QUOTE_CONTEXT_CHARS,
};
use feedback_store::{
    BulkMutationDecision, DiskFeedbackStore, FeedbackStore, StoreConfig, DEFAULT_LOCK_TIMEOUT,
    STORE_DIR_NAME,
};
use ignore::WalkBuilder;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::error::AppError;
use crate::paths::{
    classify_workspace_media_type, mime_type_for_path, resolve_jailed_path,
    resolve_untrusted_workspace_path, url_encode,
};
use crate::reanchor::{AnchorReconciler, BaselineAnchorReconciler, CachedArtifactFile};
use crate::watcher::{start_workspace_watcher, RecentWriteTracker, WatcherHandle};

const DEFAULT_LIST_LIMIT: u32 = 200;
const DEFAULT_WATCH_DEBOUNCE: Duration = Duration::from_millis(60);
const EVENT_BUS_CAPACITY: usize = 256;

/// Configuration options for constructing [`FeedbackService`].
#[derive(Debug, Clone)]
pub struct ServiceConfig {
    pub workspace_root: PathBuf,
    pub allow_agent_resolve: bool,
    pub lock_timeout: Duration,
    pub watch_debounce: Duration,
}

impl ServiceConfig {
    pub fn new(workspace_root: impl Into<PathBuf>) -> Self {
        Self {
            workspace_root: workspace_root.into(),
            allow_agent_resolve: false,
            lock_timeout: DEFAULT_LOCK_TIMEOUT,
            watch_debounce: DEFAULT_WATCH_DEBOUNCE,
        }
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
    pub tombstones: usize,
    pub detached_threads: usize,
    pub corrupt_files: Vec<String>,
    pub stale_tmp_files: Vec<String>,
    pub warnings: Vec<String>,
}

/// Layer 2 application facade coordinating persistence, path jailing, file discovery,
/// live drift resolution, and event broadcasting.
pub struct FeedbackService {
    canonical_workspace_root: PathBuf,
    store: Arc<dyn FeedbackStore>,
    reconciler: Arc<dyn AnchorReconciler>,
    state_machine_config: StateMachineConfig,
    watch_debounce: Duration,
    events_tx: broadcast::Sender<HostEvent>,
    recent_writes: Arc<Mutex<RecentWriteTracker>>,
}

impl FeedbackService {
    pub fn open(config: ServiceConfig) -> Result<Self, AppError> {
        let canonical_workspace_root = fs::canonicalize(&config.workspace_root).map_err(|err| {
            AppError::Internal(format!(
                "failed to canonicalize workspace root `{}`: {err}",
                config.workspace_root.display()
            ))
        })?;

        let store: Arc<dyn FeedbackStore> = Arc::new(DiskFeedbackStore::with_lock_timeout(
            &canonical_workspace_root,
            config.lock_timeout,
        ));

        Ok(Self::with_components(
            canonical_workspace_root,
            store,
            Arc::new(BaselineAnchorReconciler),
            StateMachineConfig {
                allow_agent_resolve: config.allow_agent_resolve,
            },
            config.watch_debounce,
        ))
    }

    pub fn with_components(
        canonical_workspace_root: PathBuf,
        store: Arc<dyn FeedbackStore>,
        reconciler: Arc<dyn AnchorReconciler>,
        state_machine_config: StateMachineConfig,
        watch_debounce: Duration,
    ) -> Self {
        let (events_tx, _) = broadcast::channel(EVENT_BUS_CAPACITY);
        Self {
            canonical_workspace_root,
            store,
            reconciler,
            state_machine_config,
            watch_debounce,
            events_tx,
            recent_writes: Arc::new(Mutex::new(RecentWriteTracker::default())),
        }
    }

    pub fn with_reconciler(mut self, reconciler: Arc<dyn AnchorReconciler>) -> Self {
        self.reconciler = reconciler;
        self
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

    pub fn state_machine_config(&self) -> StateMachineConfig {
        self.state_machine_config
    }

    pub fn subscribe(&self) -> broadcast::Receiver<HostEvent> {
        self.events_tx.subscribe()
    }

    pub fn start_watcher(&self) -> Result<WatcherHandle, AppError> {
        start_workspace_watcher(
            self.canonical_workspace_root.clone(),
            Arc::clone(&self.store),
            Arc::clone(&self.recent_writes),
            self.events_tx.clone(),
            self.watch_debounce,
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

        let active_threads = self.store.list()?;
        let mut counts_by_path: HashMap<String, (u32, u32, u32)> = HashMap::new();
        for stored in &active_threads {
            if let Some(target_path) = stored.item.anchor.target.path() {
                let entry = counts_by_path
                    .entry(target_path.as_str().to_string())
                    .or_default();
                match stored.item.status {
                    FeedbackStatus::Open => entry.0 += 1,
                    FeedbackStatus::Addressed => entry.1 += 1,
                    FeedbackStatus::NeedsClarification | FeedbackStatus::Resolved => {}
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

            let (open_count, addressed_count, total_count) = counts_by_path
                .get(safe_rel.as_str())
                .copied()
                .unwrap_or((0, 0, 0));

            entries.push(WorkspaceFileEntry {
                path: safe_rel,
                media_type,
                size_bytes: meta.len(),
                open_count,
                addressed_count,
                total_count,
            });
        }

        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(entries)
    }

    /// Reads an artifact payload (`ArtifactContent::Text` or `ArtifactContent::Binary`).
    pub fn read_artifact(&self, target: &ArtifactTarget) -> Result<ArtifactContent, AppError> {
        match target {
            ArtifactTarget::WorkspaceFile {
                path, media_type, ..
            } => {
                let abs_path = self.resolve_jailed_path(path)?;
                let bytes = read_workspace_bytes(&abs_path, path.as_str())?;
                let sha256 = Sha256Hex::hash_bytes(&bytes);
                let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);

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
                            git_head_oid: None,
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
                                git_head_oid: None,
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
            ArtifactTarget::GitDiffEntry { .. } | ArtifactTarget::ExternalArtifact { .. } => {
                Err(AppError::Unsupported(
                    "GitDiffEntry and ExternalArtifact reading are not yet implemented".to_string(),
                ))
            }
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

    /// Creates a new feedback thread, auto-populating `WorkspaceFile.sha256` and empty
    /// `TextQuote`s for `TextRange` / `MarkdownBlock` selectors before domain validation.
    pub fn create_feedback(&self, mut req: CreateFeedbackRequest) -> Result<FeedbackDetail, AppError> {
        if let ArtifactTarget::WorkspaceFile {
            path,
            media_type,
            sha256,
            ..
        } = &mut req.anchor.target
        {
            let abs_path = self.resolve_jailed_path(path)?;
            let bytes = read_workspace_bytes(&abs_path, path.as_str())?;
            if sha256.is_none() {
                *sha256 = Some(Sha256Hex::hash_bytes(&bytes));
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

        let item = FeedbackItem::create(
            CreateFeedbackInput {
                id: None,
                message_id: None,
                author: req.author,
                body: req.body,
                severity: req.severity,
                tags: req.tags,
                anchor: req.anchor,
                source_hints: req.source_hints,
                initial_status: req.initial_status,
            },
            Utc::now(),
        )?;

        let saved = self.store.create(item)?;
        self.record_and_broadcast(saved.item.id, Some(saved.etag.clone()), "created");
        Ok(self.build_detail(saved.item, saved.etag))
    }

    /// Queries non-deleted feedback threads, returning status counts (scoped by `query.path`
    /// before status filtering), sorted by `(updated_at DESC, id ASC)`.
    pub fn list_feedback(&self, query: &ListFeedbackQuery) -> Result<ListFeedbackResponse, AppError> {
        let all = self.store.list()?;

        let path_scoped: Vec<_> = match query.path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            Some(path_filter) => all
                .into_iter()
                .filter(|stored| thread_matches_path(&stored.item, path_filter))
                .collect(),
            None => all,
        };

        let mut counts = StatusCounts::default();
        for stored in &path_scoped {
            counts.increment(stored.item.status);
        }

        let search_needle = query
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase);

        let mut matched: Vec<_> = path_scoped
            .into_iter()
            .filter(|stored| {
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
                if let Some(sev) = query.severity {
                    if item.severity != Some(sev) {
                        return false;
                    }
                }
                if let Some(tag) = query.tag.as_deref().filter(|t| !t.is_empty()) {
                    if !item.tags.contains(tag) {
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

        matched.sort_by(|a, b| {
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
            .map(|stored| {
                let resolution = self.reconciler.resolve(
                    &self.canonical_workspace_root,
                    &stored.item,
                    &mut file_cache,
                );
                FeedbackSummary::from_item(&stored.item, stored.etag, resolution.as_ref())
            })
            .collect();

        Ok(ListFeedbackResponse {
            counts,
            items,
            total_matched,
        })
    }

    pub fn get_feedback(&self, id_or_prefix: &str) -> Result<FeedbackDetail, AppError> {
        let stored = self.store.get_by_ref(id_or_prefix)?;
        Ok(self.build_detail(stored.item, stored.etag))
    }

    pub fn reply_feedback(
        &self,
        id_or_prefix: &str,
        req: ReplyFeedbackRequest,
    ) -> Result<FeedbackDetail, AppError> {
        let id = self.store.resolve_id(id_or_prefix)?;
        let expected_etag = req.expected_etag.clone();
        let command = if req.needs_clarification {
            FeedbackCommand::RequestClarification {
                message_id: None,
                author: req.author,
                question: req.body,
            }
        } else {
            FeedbackCommand::Reply {
                message_id: None,
                author: req.author,
                body: req.body,
            }
        };

        let saved = self.mutate_and_map(id, expected_etag.as_ref(), |item| {
            let now = Utc::now().max(item.updated_at);
            item.apply(command.clone(), now, self.state_machine_config)?;
            Ok(())
        })?;

        self.record_and_broadcast(id, Some(saved.etag.clone()), "replied");
        Ok(self.build_detail(saved.item, saved.etag))
    }

    pub fn address_feedback(
        &self,
        id_or_prefix: &str,
        req: AddressFeedbackRequest,
    ) -> Result<FeedbackDetail, AppError> {
        let id = self.store.resolve_id(id_or_prefix)?;
        let expected_etag = req.expected_etag.clone();

        let saved = self.mutate_and_map(id, expected_etag.as_ref(), |item| {
            let artifact_sha256 = match &req.artifact_sha256 {
                Some(sha) => Some(sha.clone()),
                None => self.current_workspace_target_sha256(&item.anchor.target),
            };
            let now = Utc::now().max(item.updated_at);
            item.apply(
                FeedbackCommand::Address {
                    message_id: None,
                    author: req.author.clone(),
                    summary: req.summary.clone(),
                    commit_oid: req.commit_oid.clone(),
                    artifact_sha256,
                    files_touched: req.files_touched.clone(),
                },
                now,
                self.state_machine_config,
            )?;
            Ok(())
        })?;

        self.record_and_broadcast(id, Some(saved.etag.clone()), "addressed");
        Ok(self.build_detail(saved.item, saved.etag))
    }

    pub fn resolve_feedback(
        &self,
        id_or_prefix: &str,
        req: ResolveFeedbackRequest,
    ) -> Result<FeedbackDetail, AppError> {
        let id = self.store.resolve_id(id_or_prefix)?;
        let expected_etag = req.expected_etag.clone();

        let saved = self.mutate_and_map(id, expected_etag.as_ref(), |item| {
            let now = Utc::now().max(item.updated_at);
            item.apply(
                FeedbackCommand::Resolve {
                    message_id: None,
                    author: req.author.clone(),
                    disposition: req.disposition,
                    note: req.note.clone(),
                },
                now,
                self.state_machine_config,
            )?;
            Ok(())
        })?;

        self.record_and_broadcast(id, Some(saved.etag.clone()), "resolved");
        Ok(self.build_detail(saved.item, saved.etag))
    }

    pub fn bulk_resolve_feedback(
        &self,
        req: BulkResolveRequest,
    ) -> Result<BulkResolveResponse, AppError> {
        req.author.validate()?;
        if req.author.is_agent() && !self.state_machine_config.allow_agent_resolve {
            return Err(DomainError::UnauthorizedActor {
                action: "resolve".to_string(),
                actor: req.author.actor_label(),
                reason: "agents cannot resolve feedback unless --allow-agent-resolve is enabled"
                    .to_string(),
            }
            .into());
        }

        let target_status = req.status.unwrap_or(FeedbackStatus::Addressed);
        let disposition = req.disposition.unwrap_or(ResolutionDisposition::Fixed);

        let candidate_ids: Vec<ThreadId> = match req.thread_ids {
            Some(ids) => ids,
            None => self
                .store
                .list()?
                .into_iter()
                .filter(|stored| stored.item.status == target_status)
                .map(|stored| stored.item.id)
                .collect(),
        };

        let outcome = self.store.bulk_mutate(&candidate_ids, &mut |item| {
            if item.deleted_at.is_some() || item.status != target_status {
                return Ok(BulkMutationDecision::Skip);
            }
            let now = Utc::now().max(item.updated_at);
            item.apply(
                FeedbackCommand::Resolve {
                    message_id: None,
                    author: req.author.clone(),
                    disposition,
                    note: req.note.clone(),
                },
                now,
                self.state_machine_config,
            )?;
            Ok(BulkMutationDecision::Persist)
        })?;

        let mut resolved_ids = Vec::with_capacity(outcome.updated.len());
        {
            let mut tracker = self.recent_writes.lock();
            for saved in &outcome.updated {
                tracker.record(saved.item.id, saved.etag.clone());
                resolved_ids.push(saved.item.id);
            }
        }
        if !resolved_ids.is_empty() {
            let _ = self.events_tx.send(HostEvent::StoreUpdated {
                thread_id: None,
                etag: None,
                action: Some("bulk_resolved".to_string()),
            });
        }

        Ok(BulkResolveResponse {
            resolved_count: u32::try_from(resolved_ids.len()).unwrap_or(u32::MAX),
            resolved_ids,
        })
    }

    pub fn reopen_feedback(
        &self,
        id_or_prefix: &str,
        req: ReopenFeedbackRequest,
    ) -> Result<FeedbackDetail, AppError> {
        let id = self.store.resolve_id(id_or_prefix)?;
        let expected_etag = req.expected_etag.clone();

        let saved = self.mutate_and_map(id, expected_etag.as_ref(), |item| {
            let now = Utc::now().max(item.updated_at);
            item.apply(
                FeedbackCommand::Reopen {
                    message_id: None,
                    author: req.author.clone(),
                    reason: req.reason.clone(),
                },
                now,
                self.state_machine_config,
            )?;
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
        let id = self.store.resolve_id(id_or_prefix)?;
        let stored = self.store.get(id)?;
        let now = Utc::now().max(stored.item.updated_at);
        let deleted = self
            .store
            .soft_delete(id, req.expected_etag.as_ref(), now)
            .map_err(|err| {
                AppError::from_store(err, |item, etag| self.build_detail(item, etag))
            })?;

        self.record_and_broadcast(id, Some(deleted.etag), "deleted");
        Ok(())
    }

    pub fn refresh_feedback(
        &self,
        id_or_prefix: Option<&str>,
        _path: Option<&str>,
    ) -> Result<(), AppError> {
        let thread_id = match id_or_prefix {
            Some(prefix) => Some(self.store.resolve_id(prefix)?),
            None => None,
        };
        let _ = self.events_tx.send(HostEvent::StoreUpdated {
            thread_id,
            etag: None,
            action: Some("refreshed".to_string()),
        });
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

        let mut active_threads = 0usize;
        let mut tombstones = 0usize;
        let mut detached_threads = 0usize;
        let mut corrupt_files = Vec::new();
        let mut stale_tmp_files = Vec::new();
        let mut warnings = Vec::new();

        if let Ok(entries) = fs::read_dir(layout.threads_dir()) {
            let mut file_cache = HashMap::new();
            for entry in entries.flatten() {
                let path = entry.path();
                let name = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default()
                    .to_string();

                if name.contains(".tmp") {
                    stale_tmp_files.push(name);
                    continue;
                }
                if !name.ends_with(".json") || name.starts_with('.') {
                    continue;
                }

                match fs::read_to_string(&path)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<FeedbackItem>(&raw).ok())
                    .filter(|item| item.validate().is_ok())
                {
                    Some(item) => {
                        if item.deleted_at.is_some() {
                            tombstones += 1;
                        } else {
                            active_threads += 1;
                            if let Some(res) = self.reconciler.resolve(
                                &self.canonical_workspace_root,
                                &item,
                                &mut file_cache,
                            ) {
                                if matches!(
                                    res.status,
                                    feedback_domain::AnchorDriftStatus::Detached
                                ) {
                                    detached_threads += 1;
                                }
                            }
                        }
                    }
                    None => corrupt_files.push(name),
                }
            }
        }

        if store_initialized && (!gitignore_present || !gitattributes_present) {
            warnings.push("store metadata files (.gitignore/.gitattributes) are incomplete".to_string());
        }
        if !corrupt_files.is_empty() {
            warnings.push(format!(
                "{} corrupt thread file(s) detected",
                corrupt_files.len()
            ));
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
            tombstones,
            detached_threads,
            corrupt_files,
            stale_tmp_files,
            warnings,
        })
    }

    fn mutate_and_map(
        &self,
        id: ThreadId,
        expected_etag: Option<&Sha256Hex>,
        mut mutate: impl FnMut(&mut FeedbackItem) -> Result<(), feedback_store::StoreError>,
    ) -> Result<feedback_store::StoredThread, AppError> {
        self.store
            .mutate_thread(id, expected_etag, &mut mutate)
            .map_err(|err| AppError::from_store(err, |item, etag| self.build_detail(item, etag)))
    }

    fn build_detail(&self, item: FeedbackItem, etag: Sha256Hex) -> FeedbackDetail {
        let mut cache = HashMap::new();
        let resolution =
            self.reconciler
                .resolve(&self.canonical_workspace_root, &item, &mut cache);
        FeedbackDetail {
            item,
            etag,
            resolution,
        }
    }

    fn current_workspace_target_sha256(&self, target: &ArtifactTarget) -> Option<Sha256Hex> {
        let ArtifactTarget::WorkspaceFile { path, .. } = target else {
            return None;
        };
        let abs = self.resolve_jailed_path(path).ok()?;
        let bytes = fs::read(abs).ok()?;
        Some(Sha256Hex::hash_bytes(&bytes))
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

    if item
        .tags
        .iter()
        .any(|tag| tag.to_lowercase().contains(needle_lower))
    {
        return true;
    }

    item.messages.iter().any(|msg| match &msg.kind {
        MessageKind::Comment { body } => body.to_lowercase().contains(needle_lower),
        MessageKind::ClarificationRequested { question } => {
            question.to_lowercase().contains(needle_lower)
        }
        MessageKind::Addressed { info } => info.summary.to_lowercase().contains(needle_lower),
        MessageKind::Resolved { info } => info
            .note
            .as_deref()
            .is_some_and(|note| note.to_lowercase().contains(needle_lower)),
        MessageKind::Reopened { reason } => reason
            .as_deref()
            .is_some_and(|r| r.to_lowercase().contains(needle_lower)),
    })
}

fn path_to_posix(rel: &Path) -> Option<String> {
    let mut segments = Vec::new();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(s) => segments.push(s.to_str()?),
            _ => return None,
        }
    }
    if segments.is_empty() {
        None
    } else {
        Some(segments.join("/"))
    }
}
