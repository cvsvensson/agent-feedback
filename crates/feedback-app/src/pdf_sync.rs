use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use chrono::Utc;
use feedback_domain::{
    ArtifactTarget, AuthorKind, DomainError, FeedbackItem, HostEvent, SafeRelativePath, Sha256Hex,
};
use feedback_resolvers::extract_pdf_annotations_from_bytes;
use feedback_store::{FeedbackStore, StoreError, STORE_DIR_NAME};
use ignore::WalkBuilder;
use parking_lot::Mutex;
use tokio::sync::broadcast;
use tracing::{debug, warn};

use crate::error::AppError;
use crate::paths::{path_to_posix, resolve_jailed_path};
use crate::providers::{GitProvider, SourceResolver};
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

        let extracted = match extract_pdf_annotations_from_bytes(rel_path, &bytes) {
            Ok(annots) => annots,
            Err(err) => {
                debug!(
                    path = %rel_path,
                    error = %err,
                    "skipping native PDF annotation ingestion due to PDF parse error"
                );
                self.pdf_scan_cache.lock().insert(
                    rel_path.clone(),
                    PdfScanStamp {
                        modified,
                        len,
                        sha256,
                    },
                );
                return Ok(0);
            }
        };

        let mut created_count = 0usize;
        if !extracted.is_empty() {
            let git_head_oid = self.git_provider.head_oid(&self.canonical_workspace_root);
            for ann in extracted {
                match self.store.get(ann.thread_id) {
                    Ok(_) => continue,
                    Err(StoreError::Domain(DomainError::NotFound { .. })) => {}
                    Err(err) => {
                        warn!(
                            thread_id = %ann.thread_id,
                            path = %rel_path,
                            error = %err,
                            "skipping annotation sync because existing store entry could not be read"
                        );
                        continue;
                    }
                }

                let mut anchor = ann.anchor;
                if let ArtifactTarget::WorkspaceFile {
                    git_head_oid: slot, ..
                } = &mut anchor.target
                {
                    *slot = git_head_oid.clone();
                }

                let source_hints = self
                    .source_resolver
                    .resolve_hints(&self.canonical_workspace_root, &anchor);

                let item = FeedbackItem::create_with_ids(
                    ann.thread_id,
                    ann.message_id,
                    anchor,
                    ann.body,
                    AuthorKind::User,
                    source_hints,
                    Utc::now(),
                )?;

                match self.store.create(item) {
                    Ok(saved) => {
                        created_count += 1;
                        self.recent_writes
                            .lock()
                            .record(saved.item.id, saved.etag.clone());
                        let _ = self.events_tx.send(HostEvent::StoreUpdated {
                            thread_id: Some(saved.item.id),
                            etag: Some(saved.etag),
                            action: Some("created".to_string()),
                        });
                    }
                    Err(StoreError::Domain(DomainError::Validation(_)))
                        if self.store.get(ann.thread_id).is_ok() =>
                    {
                        // Concurrent sync persisted this deterministic thread first.
                    }
                    Err(err) => return Err(AppError::from(err)),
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
        Ok(created_count)
    }
}

pub(crate) fn is_pdf_path(rel_path: &SafeRelativePath) -> bool {
    rel_path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
}
