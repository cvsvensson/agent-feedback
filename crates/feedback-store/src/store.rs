use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use feedback_domain::{
    resolve_short_id, DomainError, FeedbackItem, Sha256Hex, ThreadId, CURRENT_SCHEMA_VERSION,
};

use crate::error::StoreError;
use crate::layout::{StoreConfig, StoreLayout};

/// Default bounded timeout waiting for an advisory thread lock.
pub const DEFAULT_LOCK_TIMEOUT: Duration = Duration::from_secs(5);

const RENAME_MAX_ATTEMPTS: usize = 5;
const RENAME_BASE_DELAYS_MS: [u64; RENAME_MAX_ATTEMPTS] = [5, 10, 20, 40, 80];

/// A persisted feedback thread paired with its canonical content-hash `etag`.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredThread {
    pub item: FeedbackItem,
    pub etag: Sha256Hex,
}

/// Control decision returned by [`FeedbackStore::bulk_mutate`] callbacks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BulkMutationDecision {
    /// Persist the mutated `FeedbackItem` back to disk atomically.
    Persist,
    /// Leave the thread untouched on disk.
    Skip,
}

/// Summary of threads modified during a [`FeedbackStore::bulk_mutate`] call.
#[derive(Debug, Clone, Default)]
pub struct BulkMutationOutcome {
    pub updated: Vec<StoredThread>,
}

/// Layer 1 abstraction over per-thread feedback persistence (`DESIGN.md §4.1–4.2`).
pub trait FeedbackStore: Send + Sync {
    fn layout(&self) -> &StoreLayout;
    fn ensure_initialized(&self) -> Result<StoreConfig, StoreError>;
    fn is_initialized(&self) -> bool;
    fn read_config(&self) -> Result<Option<StoreConfig>, StoreError>;

    /// Resolves a full UUID or unambiguous `>= 6`-character hex prefix against active threads.
    fn resolve_id(&self, id_or_prefix: &str) -> Result<ThreadId, StoreError>;

    /// Reads an active (non-deleted) thread by exact ID.
    fn get(&self, id: ThreadId) -> Result<StoredThread, StoreError>;

    /// Reads a thread by exact ID even if soft-deleted (`deleted_at.is_some()`).
    fn get_including_tombstone(&self, id: ThreadId) -> Result<Option<StoredThread>, StoreError>;

    /// Lists all active (non-deleted) threads on disk.
    fn list(&self) -> Result<Vec<StoredThread>, StoreError>;

    /// Lists all persisted threads including soft-deleted tombstones (for `import` & `doctor`).
    fn list_all_including_tombstones(&self) -> Result<Vec<StoredThread>, StoreError>;

    /// Validates and persists a brand-new thread file under its exclusive advisory lock.
    fn create(&self, item: FeedbackItem) -> Result<StoredThread, StoreError>;

    /// Mutates a single thread under exclusive lock with optional `expected_etag` CAS check.
    fn mutate_thread(
        &self,
        id: ThreadId,
        expected_etag: Option<&Sha256Hex>,
        mutate: &mut dyn FnMut(&mut FeedbackItem) -> Result<(), StoreError>,
    ) -> Result<StoredThread, StoreError>;

    /// Soft-deletes a thread (`deleted_at = Some(now)`), preserving its tombstone on disk.
    fn soft_delete(
        &self,
        id: ThreadId,
        expected_etag: Option<&Sha256Hex>,
        now: DateTime<Utc>,
    ) -> Result<StoredThread, StoreError>;

    /// Acquires locks in ascending `ThreadId` order and mutates matching threads atomically per file.
    fn bulk_mutate(
        &self,
        ids: &[ThreadId],
        mutate: &mut dyn FnMut(&mut FeedbackItem) -> Result<BulkMutationDecision, StoreError>,
    ) -> Result<BulkMutationOutcome, StoreError>;

    /// Resolves `id_or_prefix` and loads the active thread.
    fn get_by_ref(&self, id_or_prefix: &str) -> Result<StoredThread, StoreError> {
        let id = self.resolve_id(id_or_prefix)?;
        self.get(id)
    }
}

/// Lock-coordinated per-thread disk persistence under `<workspace>/.agent-feedback/`.
#[derive(Debug, Clone)]
pub struct DiskFeedbackStore {
    layout: StoreLayout,
    lock_timeout: Duration,
}

impl DiskFeedbackStore {
    pub fn new(workspace_root: impl Into<PathBuf>) -> Self {
        Self::with_lock_timeout(workspace_root, DEFAULT_LOCK_TIMEOUT)
    }

    pub fn with_lock_timeout(workspace_root: impl Into<PathBuf>, lock_timeout: Duration) -> Self {
        Self {
            layout: StoreLayout::new(workspace_root),
            lock_timeout,
        }
    }

    pub fn lock_timeout(&self) -> Duration {
        self.lock_timeout
    }

    fn read_thread_file(&self, path: &Path) -> Result<Option<StoredThread>, StoreError> {
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(StoreError::io("read", path, err)),
        };

        let item: FeedbackItem =
            serde_json::from_str(&raw).map_err(|err| StoreError::CorruptThreadFile {
                path: path.to_path_buf(),
                reason: err.to_string(),
            })?;

        if item.schema_version != CURRENT_SCHEMA_VERSION {
            return Err(StoreError::CorruptThreadFile {
                path: path.to_path_buf(),
                reason: format!("unsupported schema_version {}", item.schema_version),
            });
        }

        item.validate().map_err(|err| StoreError::CorruptThreadFile {
            path: path.to_path_buf(),
            reason: err.to_string(),
        })?;

        let etag = item.compute_etag()?;
        Ok(Some(StoredThread { item, etag }))
    }

    fn write_thread_atomic(&self, item: &FeedbackItem) -> Result<StoredThread, StoreError> {
        item.validate()?;
        let json = serialize_thread_pretty(item)?;
        let etag = Sha256Hex::hash_bytes(json.as_bytes());
        let target_path = self.layout.thread_path(item.id);
        let threads_dir = self.layout.threads_dir();

        fs::create_dir_all(&threads_dir)
            .map_err(|err| StoreError::io("create directory", &threads_dir, err))?;

        let (tmp_path, mut tmp_file) = create_unique_temp_file(&threads_dir, item.id)?;
        if let Err(err) = tmp_file.write_all(json.as_bytes()) {
            drop(tmp_file);
            let _ = fs::remove_file(&tmp_path);
            return Err(StoreError::io("write", &tmp_path, err));
        }
        if let Err(err) = tmp_file.sync_data() {
            drop(tmp_file);
            let _ = fs::remove_file(&tmp_path);
            return Err(StoreError::io("sync", &tmp_path, err));
        }
        // Close the file handle before renaming (required on Windows).
        drop(tmp_file);

        if let Err(err) = rename_with_retry(&tmp_path, &target_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        Ok(StoredThread {
            item: item.clone(),
            etag,
        })
    }

    fn scan_thread_paths(&self) -> Result<Vec<(ThreadId, PathBuf)>, StoreError> {
        let threads_dir = self.layout.threads_dir();
        let entries = match fs::read_dir(&threads_dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(StoreError::io("read directory", &threads_dir, err)),
        };

        let mut results = Vec::new();
        for entry_res in entries {
            let entry = entry_res.map_err(|err| StoreError::io("read directory", &threads_dir, err))?;
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            // Skip dotfiles and temporary atomic-write staging files.
            if file_name.starts_with('.') || file_name.contains(".tmp") {
                continue;
            }
            let Some(stem) = file_name.strip_suffix(".json") else {
                continue;
            };
            let Ok(id) = ThreadId::parse_str(stem) else {
                continue;
            };
            results.push((id, path));
        }
        results.sort_by_key(|(id, _)| *id);
        Ok(results)
    }

    fn open_sorted_locks(
        &self,
        ids: &[ThreadId],
    ) -> Result<Vec<(ThreadId, PathBuf, fd_lock::RwLock<File>)>, StoreError> {
        let mut sorted: BTreeSet<ThreadId> = ids.iter().copied().collect();
        let locks_dir = self.layout.thread_locks_dir();
        fs::create_dir_all(&locks_dir)
            .map_err(|err| StoreError::io("create directory", &locks_dir, err))?;

        let mut locks = Vec::with_capacity(sorted.len());
        for id in std::mem::take(&mut sorted) {
            let lock_path = self.layout.thread_lock_path(id);
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(&lock_path)
                .map_err(|err| StoreError::io("open lockfile", &lock_path, err))?;
            locks.push((id, lock_path, fd_lock::RwLock::new(file)));
        }
        Ok(locks)
    }

    fn with_thread_lock<F, R>(&self, id: ThreadId, f: F) -> Result<R, StoreError>
    where
        F: FnOnce() -> Result<R, StoreError>,
    {
        let mut locks = self.open_sorted_locks(&[id])?;
        let deadline = Instant::now() + self.lock_timeout;
        let mut callback = Some(f);
        with_sorted_locks_rec(&mut locks, self.lock_timeout, deadline, &mut callback)
    }

    fn with_sorted_thread_locks<F, R>(&self, ids: &[ThreadId], f: F) -> Result<R, StoreError>
    where
        F: FnOnce() -> Result<R, StoreError>,
    {
        if ids.is_empty() {
            return f();
        }
        let mut locks = self.open_sorted_locks(ids)?;
        let deadline = Instant::now() + self.lock_timeout;
        let mut callback = Some(f);
        with_sorted_locks_rec(&mut locks, self.lock_timeout, deadline, &mut callback)
    }
}

impl FeedbackStore for DiskFeedbackStore {
    fn layout(&self) -> &StoreLayout {
        &self.layout
    }

    fn ensure_initialized(&self) -> Result<StoreConfig, StoreError> {
        self.layout.ensure_initialized()
    }

    fn is_initialized(&self) -> bool {
        self.layout.is_initialized()
    }

    fn read_config(&self) -> Result<Option<StoreConfig>, StoreError> {
        self.layout.read_config()
    }

    fn resolve_id(&self, id_or_prefix: &str) -> Result<ThreadId, StoreError> {
        let trimmed = id_or_prefix.trim();
        let active_threads = self.list()?;
        let ids = active_threads.into_iter().map(|t| t.item.id);
        Ok(resolve_short_id(trimmed, ids)?)
    }

    fn get(&self, id: ThreadId) -> Result<StoredThread, StoreError> {
        let path = self.layout.thread_path(id);
        match self.read_thread_file(&path)? {
            Some(stored) if stored.item.deleted_at.is_none() => Ok(stored),
            _ => Err(DomainError::NotFound {
                entity: "thread".to_string(),
                id: id.to_string(),
            }
            .into()),
        }
    }

    fn get_including_tombstone(&self, id: ThreadId) -> Result<Option<StoredThread>, StoreError> {
        let path = self.layout.thread_path(id);
        self.read_thread_file(&path)
    }

    fn list(&self) -> Result<Vec<StoredThread>, StoreError> {
        let all = self.list_all_including_tombstones()?;
        Ok(all
            .into_iter()
            .filter(|t| t.item.deleted_at.is_none())
            .collect())
    }

    fn list_all_including_tombstones(&self) -> Result<Vec<StoredThread>, StoreError> {
        let paths = self.scan_thread_paths()?;
        let mut out = Vec::with_capacity(paths.len());
        for (_, path) in paths {
            if let Some(stored) = self.read_thread_file(&path)? {
                out.push(stored);
            }
        }
        Ok(out)
    }

    fn create(&self, item: FeedbackItem) -> Result<StoredThread, StoreError> {
        item.validate()?;
        self.ensure_initialized()?;

        let id = item.id;
        let path = self.layout.thread_path(id);
        self.with_thread_lock(id, || {
            if path.exists() {
                return Err(DomainError::validation_field(
                    "id",
                    format!("thread `{id}` already exists"),
                )
                .into());
            }
            self.write_thread_atomic(&item)
        })
    }

    fn mutate_thread(
        &self,
        id: ThreadId,
        expected_etag: Option<&Sha256Hex>,
        mutate: &mut dyn FnMut(&mut FeedbackItem) -> Result<(), StoreError>,
    ) -> Result<StoredThread, StoreError> {
        self.ensure_initialized()?;
        let path = self.layout.thread_path(id);

        self.with_thread_lock(id, || {
            let Some(mut stored) = self.read_thread_file(&path)? else {
                return Err(DomainError::NotFound {
                    entity: "thread".to_string(),
                    id: id.to_string(),
                }
                .into());
            };

            if stored.item.deleted_at.is_some() {
                return Err(DomainError::NotFound {
                    entity: "thread".to_string(),
                    id: id.to_string(),
                }
                .into());
            }

            if let Some(expected) = expected_etag {
                if &stored.etag != expected {
                    return Err(StoreError::EtagConflict {
                        thread_id: id,
                        expected_etag: expected.clone(),
                        actual_etag: stored.etag,
                        current_item: Box::new(stored.item),
                    });
                }
            }

            mutate(&mut stored.item)?;
            self.write_thread_atomic(&stored.item)
        })
    }

    fn soft_delete(
        &self,
        id: ThreadId,
        expected_etag: Option<&Sha256Hex>,
        now: DateTime<Utc>,
    ) -> Result<StoredThread, StoreError> {
        self.mutate_thread(id, expected_etag, &mut |item| {
            item.soft_delete(now)?;
            Ok(())
        })
    }

    fn bulk_mutate(
        &self,
        ids: &[ThreadId],
        mutate: &mut dyn FnMut(&mut FeedbackItem) -> Result<BulkMutationDecision, StoreError>,
    ) -> Result<BulkMutationOutcome, StoreError> {
        if ids.is_empty() {
            return Ok(BulkMutationOutcome::default());
        }
        self.ensure_initialized()?;

        let sorted_ids: Vec<ThreadId> = ids
            .iter()
            .copied()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();

        self.with_sorted_thread_locks(&sorted_ids, || {
            let mut outcome = BulkMutationOutcome::default();
            for id in &sorted_ids {
                let path = self.layout.thread_path(*id);
                let Some(mut stored) = self.read_thread_file(&path)? else {
                    continue;
                };
                if stored.item.deleted_at.is_some() {
                    continue;
                }
                if mutate(&mut stored.item)? == BulkMutationDecision::Persist {
                    let saved = self.write_thread_atomic(&stored.item)?;
                    outcome.updated.push(saved);
                }
            }
            Ok(outcome)
        })
    }
}

/// Canonical deterministic 2-space pretty-printed LF JSON serialization matching `FeedbackItem::compute_etag`.
pub fn serialize_thread_pretty(item: &FeedbackItem) -> Result<String, StoreError> {
    let mut json = serde_json::to_string_pretty(item)?;
    json.push('\n');
    Ok(json)
}

fn with_sorted_locks_rec<F, R>(
    locks: &mut [(ThreadId, PathBuf, fd_lock::RwLock<File>)],
    lock_timeout: Duration,
    deadline: Instant,
    callback: &mut Option<F>,
) -> Result<R, StoreError>
where
    F: FnOnce() -> Result<R, StoreError>,
{
    let Some(((_id, lock_path, rw_lock), rest)) = locks.split_first_mut() else {
        let f = callback
            .take()
            .expect("bulk lock continuation invoked exactly once");
        return f();
    };

    loop {
        match rw_lock.try_write() {
            Ok(_guard) => {
                return with_sorted_locks_rec(rest, lock_timeout, deadline, callback);
            }
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) =>
            {
                let now = Instant::now();
                if now >= deadline {
                    return Err(StoreError::LockTimeout {
                        path: lock_path.clone(),
                        timeout: lock_timeout,
                    });
                }
                let jitter = rand::random_range(4..=16);
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(Duration::from_millis(jitter).min(remaining));
            }
            Err(err) => return Err(StoreError::io("lock", lock_path.as_path(), err)),
        }
    }
}

fn create_unique_temp_file(threads_dir: &Path, id: ThreadId) -> Result<(PathBuf, File), StoreError> {
    for _ in 0..32 {
        let suffix: u64 = rand::random();
        let tmp_name = format!(".{id}.json.{suffix:016x}.tmp");
        let tmp_path = threads_dir.join(tmp_name);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
        {
            Ok(file) => return Ok((tmp_path, file)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(StoreError::io("create temp file", &tmp_path, err)),
        }
    }
    Err(StoreError::io(
        "create temp file",
        threads_dir,
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "exhausted temp file suffix attempts",
        ),
    ))
}

fn rename_with_retry(src: &Path, dst: &Path) -> Result<(), StoreError> {
    for (attempt, base_ms) in RENAME_BASE_DELAYS_MS.iter().enumerate() {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(err) if attempt + 1 < RENAME_MAX_ATTEMPTS && is_transient_rename_error(&err) => {
                let jitter_ms = rand::random_range(0..=10);
                let delay_ms = (*base_ms + jitter_ms).min(80);
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => return Err(StoreError::io("rename", dst, err)),
        }
    }
    unreachable!("loop returns on final attempt")
}

fn is_transient_rename_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::PermissionDenied {
        return true;
    }
    // Windows ERROR_ACCESS_DENIED (5) and ERROR_SHARING_VIOLATION (32)
    matches!(err.raw_os_error(), Some(5) | Some(32))
}
