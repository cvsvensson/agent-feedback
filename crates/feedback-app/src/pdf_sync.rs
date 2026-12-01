use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use chrono::{DateTime, Utc};
use feedback_domain::{
    ArtifactTarget, AuthorKind, CommentMessage, DomainError, FeedbackItem, HostEvent,
    SafeRelativePath, Sha256Hex, ThreadOrigin,
};
use feedback_resolvers::{
    extract_pdf_annotations_from_bytes, ExtractedPdfAnnotation, MAX_PDF_BYTES,
};
use feedback_store::{FeedbackStore, StoreError, TrustStore, STORE_DIR_NAME};
use ignore::WalkBuilder;
use parking_lot::Mutex;
use tokio::sync::broadcast;
use tracing::{debug, warn};

use crate::error::AppError;
use crate::paths::{path_to_posix, resolve_jailed_path};
use crate::providers::{GitProvider, SourceResolver};
use crate::service::record_trust;
use crate::watcher::RecentWriteTracker;

/// Cached file stamp used to skip unchanged PDFs on repeated `list_feedback` calls.
#[derive(Debug, Clone)]
pub(crate) struct PdfScanStamp {
    pub modified: Option<SystemTime>,
    pub len: u64,
    pub sha256: Sha256Hex,
}

/// Shared runtime handle for idempotent external PDF `/Annots` ingestion across
/// `FeedbackService` queries and background filesystem watcher events.
#[derive(Clone)]
pub(crate) struct PdfSyncContext {
    pub canonical_workspace_root: PathBuf,
    pub store: Arc<dyn FeedbackStore>,
    pub source_resolver: Arc<dyn SourceResolver>,
    pub git_provider: Arc<dyn GitProvider>,
    pub trust: Arc<TrustStore>,
    pub recent_writes: Arc<Mutex<RecentWriteTracker>>,
    pub events_tx: broadcast::Sender<HostEvent>,
    pub pdf_scan_cache: Arc<Mutex<HashMap<SafeRelativePath, PdfScanStamp>>>,
}

impl PdfSyncContext {
    /// Scans workspace `.pdf` files (or a targeted `.pdf` file if `target_path` names one)
    /// and ingests any newly discovered native PDF annotations idempotently.
    pub fn sync_workspace_pdfs(
        &self,
        target_path: Option<&str>,
        trust_mtime_cache: bool,
    ) -> Result<usize, AppError> {
        let mut created_total = 0usize;

        if let Some(raw) = target_path.map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(rel) = SafeRelativePath::from_lossy_platform_path(raw) {
                if is_pdf_path(&rel) {
                    return self.sync_pdf_path(&rel, trust_mtime_cache);
                }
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

        for dent_res in builder.build() {
            let Ok(dent) = dent_res else {
                continue;
            };
            if !dent.file_type().is_some_and(|ft| ft.is_file()) {
                continue;
            }
            let abs_path = dent.path();
            if !abs_path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
            {
                continue;
            }
            let Ok(rel_os) = abs_path.strip_prefix(&self.canonical_workspace_root) else {
                continue;
            };
            let Some(rel_posix) = path_to_posix(rel_os) else {
                continue;
            };
            let Ok(safe_rel) = SafeRelativePath::new(rel_posix) else {
                continue;
            };
            let Ok(canon) = fs::canonicalize(abs_path) else {
                continue;
            };
            if !canon.starts_with(&self.canonical_workspace_root) {
                continue;
            }

            created_total += self.sync_pdf_abs(&safe_rel, &canon, trust_mtime_cache)?;
        }

        Ok(created_total)
    }

    /// Syncs a single jailed workspace `.pdf` path if it exists and changed since last scan.
    pub fn sync_pdf_path(
        &self,
        rel_path: &SafeRelativePath,
        trust_mtime_cache: bool,
    ) -> Result<usize, AppError> {
        if !is_pdf_path(rel_path) {
            return Ok(0);
        }

        let abs_path = match resolve_jailed_path(&self.canonical_workspace_root, rel_path) {
            Ok(abs) => abs,
            Err(AppError::Domain(DomainError::NotFound { .. })) => {
                self.pdf_scan_cache.lock().remove(rel_path);
                return Ok(0);
            }
            Err(_) => {
                self.pdf_scan_cache.lock().remove(rel_path);
                return Ok(0);
            }
        };

        if !abs_path.is_file() {
            self.pdf_scan_cache.lock().remove(rel_path);
            return Ok(0);
        }

        self.sync_pdf_abs(rel_path, &abs_path, trust_mtime_cache)
    }

    fn sync_pdf_abs(
        &self,
        rel_path: &SafeRelativePath,
        abs_path: &Path,
        trust_mtime_cache: bool,
    ) -> Result<usize, AppError> {
        let meta = match fs::metadata(abs_path) {
            Ok(m) => m,
            Err(_) => {
                self.pdf_scan_cache.lock().remove(rel_path);
                return Ok(0);
            }
        };
        let modified = meta.modified().ok();
        let len = meta.len();
        if len > MAX_PDF_BYTES {
            debug!(path = %rel_path, "skipping annotation import from an oversized PDF");
            return Ok(0);
        }

        if trust_mtime_cache {
            if let Some(stamp) = self.pdf_scan_cache.lock().get(rel_path) {
                if stamp.len == len && stamp.modified.is_some() && stamp.modified == modified {
                    return Ok(0);
                }
            }
        }

        let bytes = match fs::read(abs_path) {
            Ok(b) => b,
            Err(_) => return Ok(0),
        };
        let sha256 = Sha256Hex::hash_bytes(&bytes);

        {
            let mut cache = self.pdf_scan_cache.lock();
            if let Some(stamp) = cache.get_mut(rel_path) {
                if stamp.sha256 == sha256 {
                    stamp.modified = modified;
                    stamp.len = len;
                    return Ok(0);
                }
            }
        }

        let extracted =
            extract_pdf_annotations_from_bytes(rel_path, &bytes).unwrap_or_else(|err| {
                debug!(
                    path = %rel_path,
                    error = %err,
                    "skipping native PDF annotation ingestion due to PDF parse error"
                );
                Vec::new()
            });

        let mut changed_count = 0usize;
        if !extracted.is_empty() {
            let record = self.trust.load();
            let git_head_oid = self.git_provider.head_oid(&self.canonical_workspace_root);
            for ann in extracted {
                if record.is_dismissed(ann.thread_id) {
                    continue;
                }
                let thread_id = ann.thread_id;
                match self.import_annotation(ann, git_head_oid.clone()) {
                    Ok(true) => changed_count += 1,
                    Ok(false) => {}
                    Err(err) => warn!(
                        thread_id = %thread_id,
                        path = %rel_path,
                        error = %err,
                        "skipping PDF annotation that could not be imported"
                    ),
                }
            }
        }

        self.pdf_scan_cache.lock().insert(
            rel_path.clone(),
            PdfScanStamp {
                modified,
                len,
                sha256,
            },
        );
        Ok(changed_count)
    }

    /// Creates the thread of a new annotation, or rewrites the imported part of an existing one
    /// whose annotation changed. Either way the thread is Incoming until the user adopts it, so
    /// changed annotation text never reaches an adopted thread silently. Returns whether the
    /// store changed.
    fn import_annotation(
        &self,
        ann: ExtractedPdfAnnotation,
        git_head_oid: Option<String>,
    ) -> Result<bool, AppError> {
        let id = ann.thread_id;
        let mut anchor = ann.anchor.clone();
        if let ArtifactTarget::WorkspaceFile {
            git_head_oid: slot, ..
        } = &mut anchor.target
        {
            *slot = git_head_oid;
        }
        let origin = ThreadOrigin::PdfAnnotation {
            author: ann.author.clone(),
        };

        let existing = match self.store.get(id) {
            Ok(stored) => Some(stored),
            Err(StoreError::Domain(DomainError::NotFound { .. })) => None,
            Err(err) => return Err(err.into()),
        };
        if existing
            .as_ref()
            .is_some_and(|stored| imported_part_matches(&stored.item, &ann))
        {
            return Ok(false);
        }

        let source_hints = self
            .source_resolver
            .resolve_hints(&self.canonical_workspace_root, &anchor);
        let now = Utc::now();

        let (saved, action) = match existing {
            None => {
                let mut item = FeedbackItem::create_with_ids(
                    id,
                    ann.message_id(0),
                    anchor,
                    ann.comments[0].clone(),
                    AuthorKind::User,
                    source_hints,
                    now,
                )?;
                item.comments
                    .extend(imported_comments(&ann, now).into_iter().skip(1));
                item.validate()?;
                match self.store.create(item) {
                    Ok(saved) => (saved, "created"),
                    // A concurrent sync persisted this deterministic thread first.
                    Err(StoreError::Domain(DomainError::Validation(_)))
                        if self.store.get(id).is_ok() =>
                    {
                        return Ok(false)
                    }
                    Err(err) => return Err(err.into()),
                }
            }
            Some(stored) => {
                let saved = self
                    .store
                    .mutate_thread(id, Some(&stored.etag), &mut |item| {
                        let kept = item.comments.split_off(imported_prefix_len(item, &ann));
                        item.comments = imported_comments(&ann, item.created_at);
                        item.comments.extend(kept);
                        item.anchor = anchor.clone();
                        item.source_hints = source_hints.clone();
                        item.updated_at = now.max(item.updated_at);
                        item.validate()?;
                        Ok(())
                    });
                match saved {
                    Ok(saved) => (saved, "updated"),
                    Err(StoreError::EtagConflict { .. }) => return Ok(false),
                    Err(err) => return Err(err.into()),
                }
            }
        };

        let etag = saved.etag.clone();
        record_trust(&self.trust, |record| record.vouch(id, origin, etag));
        self.recent_writes.lock().record(id, saved.etag.clone());
        let _ = self.events_tx.send(HostEvent::StoreUpdated {
            thread_id: Some(id),
            etag: Some(saved.etag),
            action: Some(action.to_string()),
        });
        Ok(true)
    }
}

/// Number of leading comments that were imported from the annotation (identified by id).
fn imported_prefix_len(item: &FeedbackItem, ann: &ExtractedPdfAnnotation) -> usize {
    item.comments
        .iter()
        .enumerate()
        .take_while(|(index, comment)| comment.id == ann.message_id(*index))
        .count()
}

fn imported_part_matches(item: &FeedbackItem, ann: &ExtractedPdfAnnotation) -> bool {
    imported_prefix_len(item, ann) == ann.comments.len()
        && item
            .comments
            .iter()
            .zip(&ann.comments)
            .all(|(comment, body)| &comment.body == body)
        && item.anchor.selector == ann.anchor.selector
}

fn imported_comments(
    ann: &ExtractedPdfAnnotation,
    created_at: DateTime<Utc>,
) -> Vec<CommentMessage> {
    ann.comments
        .iter()
        .enumerate()
        .map(|(index, body)| CommentMessage {
            id: ann.message_id(index),
            author: AuthorKind::User,
            body: body.clone(),
            created_at,
            extra: Default::default(),
        })
        .collect()
}
pub(crate) fn is_pdf_path(rel_path: &SafeRelativePath) -> bool {
    rel_path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
}
